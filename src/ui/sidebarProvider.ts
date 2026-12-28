/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import * as vscode from "vscode";
import { SettingsManager } from "../stores/settingsManager";
import { runAgent } from "../agent/loop";
import type { CheckpointDecision, CompactionDecision, QuotaWake, SubagentCheckpointDecision, SubagentCheckpointRequest, SubagentCheckpointWriter } from "../agent/loopTypes";
import { getThinkingLevels } from "../agent/oauth/protocols/providers/thinkingLevels.js";
import { AgentEvent, Mode, Attachment, type Step } from "../agent/types";
import { stepsTokens } from "../agent/contextEconomy";
import { restoreContext, truncateContext } from "../agent/contextState";
import { listModels, generateTitle, pickModel, completeText } from "../agent/provider";
import { buildComposerPrompt, matchSelectedModels, parseComposition, type Composition } from "../agent/teamComposer";
import { cleanRefinedText, protectMentions, REFINE_SYSTEM_PROMPT, restoreMentions } from "../agent/promptRefiner";
import { providerApiKeyPool, type ApiKeyPool } from "../agent/provider/apiKeyPool";
import { OAUTH_KINDS, isOAuthProviderKind } from "../shared/oauthProviders";
import { PROVIDER_PRESETS } from "../shared/providerCatalog";
import { renderWebviewHtml, webviewResourceRoots } from "./webviewHtml";
import { ConversationStore, capRunEvents, titleFromText, type Conversation } from "../stores/conversationStore";
import { applyModelOutputEdit, type ModelOutputEdit } from "./sidebar/modelOutputEdit";
import * as os from "node:os";
import { FeatureStore, MODEL_CATALOG, kindMatches, optionsToParams, parseContextLabel, providerEnabled, type ModelDef, type ModelOption, type ProviderConfig } from "../stores/featureStore";
import { effectiveContextLength, ensureLoaded, isRunning, serverUrlFor } from "../agent/llamacpp";
import * as ollama from "../agent/ollama";
import * as oauth from "../agent/oauth";
import { recordUsage } from "../stores/usageStore";
import { DEFAULT_APPROVAL, evaluateApproval, deniedSubject, actionTypeForCall, actionTypesForCall, subjectFor, type ApprovalActionType, type ApprovalMode, type ApprovalPolicy } from "../agent/approvalPolicy";
import { stripModelScope, suggestPattern } from "./sidebar/approvalSuggest";
import type { CheckpointPrompt, PendingApproval, QuotaResumeOptions, RunSession, SubagentCheckpointPrompt } from "./sidebar/session";
import { runHooks, runBlockingHooks } from "../integrations/hooksRunner";
import { findWorkspaceRoot, getWorkspaceRoot, safePath, withWorkspaceRoot } from "../context/workspaceUtils";
import { agentTouchedPaths } from "../shared/touchedPaths";
import { allPersonas, getPersona } from "../agent/personas";
import { pendingChanges, computeHunks } from "../stores/pendingChanges";
import { applyEvent, closeTrailingThinking, dropOpenCheckpoints, forceSettleOpenWork, parseMentionTokens, reopenInterruptedWorkForResume, renderMentionTokens, setQuestionAnswers, turnsToTranscript, type AgentEvent as SharedAgentEvent, type CheckpointBlock, type Turn } from "../shared/turns";
import type { ContextState } from "../agent/contextState";
import { resolveFileIcon, invalidateFileIconCache } from "./fileIcons";
import {
  searchFilesAndFolders, searchCommits, searchDocSources, searchTerminals,
  searchRules, searchCode, searchSkills, findSkill, branchDiffItem, resolveMentions, type MentionItem as HostMentionItem,
} from "../context/mentions";
import { getLog, logError } from "../logging";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { RunJournal } from "../stores/runJournal";
import { workspaceStorageDirectory } from "./sidebar/storage";
import { createConversationWorktree } from "../integrations/worktrees";
import { reviewInstructions, type QueuedMessage, type ReviewTarget, type GoalStatus, type ChatWorkspaceState } from "../shared/chatSession";
import { buildContinuationMessage, carryCollaborators, checkpointDirectory, decideAccountSwitch, IDLE_CHECKPOINT_MIN_TOKENS, idleCheckpointDelay, isCacheCold, readCheckpoint, type CheckpointRecord, type ContinuationReason } from "../agent/checkpoint";
import type { ContinuationInfo } from "../shared/turns";

/** Chat links may only open ordinary web pages. */
function isWebUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try { const url = new URL(value); return url.protocol === "http:" || url.protocol === "https:"; } catch { return false; }
}

/**
 * Edge of the chat view the docked history panel opens on. VS Code does not reveal whether
 * a view lives in the secondary sidebar, so `auto` follows the primary sidebar location and
 * users can override it with `ocursor.historyPanel.side`.
 */
export function historyPanelSide(): "left" | "right" {
  const override = vscode.workspace.getConfiguration("ocursor").get<string>("historyPanel.side", "auto");
  if (override === "left" || override === "right") return override;
  return vscode.workspace.getConfiguration("workbench").get<string>("sideBar.location", "left") === "right" ? "right" : "left";
}

/** Attach each model's selectable thinking levels so in-chat retry pickers only offer valid ones. */
function withThinkingLevels(list: ModelDef[]): (ModelDef & { thinkingLevels?: string[] })[] {
  return list.map((m) => {
    const kind = Array.isArray(m.kind) ? m.kind[0] : m.kind;
    const levels = getThinkingLevels(kind ?? "", m.modelId ?? stripModelScope(m.id));
    return levels?.length ? { ...m, thinkingLevels: [...levels] } : m;
  });
}

/** The request that opens a continuation; `account: ""` = Auto, `servingAccount` = the account the work moves to. */
interface ContinuationRequest { text?: string; attachments?: Attachment[]; model?: string; mode?: Mode; account?: string; requestId?: string; servingAccount?: string }

/** An open decision card. `item` is the request it holds back; `resolve` answers a run waiting on a forced switch. */
interface CheckpointCard {
  prompt: CheckpointPrompt;
  item?: QueuedMessage;
  request?: ContinuationRequest;
  resolve?: (decision: CheckpointDecision) => void;
  busy?: boolean;
}

export class SidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "ocursor.chatView";
  private _view?: vscode.WebviewView;
  /** One independent agent run per conversation, so chats run concurrently. */
  private _sessions = new Map<string, RunSession>();
  private _deleting = new Set<string>();
  private _titleAborts = new Map<string, AbortController>();
  private _currentMode: Mode = "agent";
  private _queueWorkers = new Map<string, Promise<void>>();
  private _queuePaused = new Set<string>();
  /** Serialize queue controls, and keep submissions from resuming a handoff. */
  private _queueActions = new Map<string, Promise<void>>();
  private _pendingNewConversation?: Promise<string>;
  private _workflowReady: Promise<void>;
  private _journals = new Map<string, RunJournal>();
  private _disposed = false;
  /** Mentions requested before the webview reported `ready` (e.g. the first Ctrl+L). */
  private _pendingMentions: HostMentionItem[] = [];
  private _webviewReady = false;
  /** Shared debug/log output channel (View → Output → "OpenCursor"). */
  public static get log(): vscode.OutputChannel {
    return getLog();
  }
  private _store: ConversationStore;
  private _activeId?: string;
  /** Persona selected for the next new conversation (overrides the global default). */
  private _pendingPersonaId?: string;
  /** Original ("before") file contents keyed by path, for the diff virtual-doc provider. */
  /** Ids of locally-pulled Ollama models (for routing without a provider entry). */
  private _ollamaModelIds = new Set<string>();
  /** Map fetched model id -> provider id that served it (for exact routing). */
  private _modelProvider = new Map<string, string>();
  /** Map model id -> OAuth provider kind that serves it. */
  private _oauthModelKind = new Map<string, oauth.OAuthKind>();
  /** Last successful provider→ids fetch. Disk-backed so startup paints before network. */
  private _fetchedCache: { providerId: string; ids: string[] }[] | null = null;
  private _fetchInflight: Promise<void> | null = null;
  private _fetchNeedsRefresh = false;
  private static readonly MODELS_CACHE_KEY = "ocursor.modelsFetched.v1";

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly settingsManager: SettingsManager,
    private readonly featureStore: FeatureStore
  ) {
    this._store = new ConversationStore(context);
    this._workflowReady = this._store.recoverInterruptedRuns();
    void this._workflowReady
      .then(() => this._store.backfillPreviews())
      .then((changed) => { if (changed) this._sendConversations(); })
      .catch((error) => logError("conversation.backfillPreviews", error));
    const disk = context.globalState.get<{ fetched: { providerId: string; ids: string[] }[] }>(
      SidebarProvider.MODELS_CACHE_KEY,
    );
    if (disk?.fetched?.length) this._fetchedCache = disk.fetched;
  }

  public async newChat(): Promise<void> {
    await vscode.commands.executeCommand("ocursor.chatView.focus");
    await this._newConversation();
  }

  public async dispose(): Promise<void> {
    this._disposed = true;
    for (const id of [...this._idleTimers.keys()]) this._clearIdleCheckpoint(id);
    for (const id of this._sessions.keys()) { this._queuePaused.add(id); this._cancelSession(id); }
    await Promise.allSettled([...this._sessions.values()].map((session) => session.done));
    await Promise.allSettled([...this._queueWorkers.values()]);
    await this._store.flush();
    await Promise.all([...this._journals.values()].map((journal) => journal.flush()));
  }

  private _sendWorkflowState() {
    const conversations = this._store.listMetadata();
    this._view?.webview.postMessage({ type: "workflowState",
      queues: Object.fromEntries(conversations.map((c) => [c.id, (c.queue ?? []).filter((item, index) => {
        const live = this._sessions.get(c.id);
        const head = live?.settled ? (c.queue ?? []).findIndex(entry => entry.status !== "running") : 0;
        // A worker starting an idle conversation is already sending its head request.
        return !(index === head && item.status === "queued" && this._queueWorkers.has(c.id)
          && (!live || live.settled) && !this._queuePaused.has(c.id) && !this._queueActions.has(c.id));
      })])),
      steeringQueues: Object.fromEntries(conversations.map(c => [c.id, c.steeringQueue ?? []])),
      goals: Object.fromEntries(conversations.filter((c) => c.goal).map((c) => [c.id, c.goal])),
    });
  }

  private async _submitMessage(data: { convId?: string | null; text: string; attachments?: Attachment[]; model?: string; mode?: Mode; requestId?: string; oauthAccountId?: string }) {
    await this._workflowReady;
    if (this._disposed) return;
    if (!data.text?.trim() && !data.attachments?.length) return;
    let id = data.convId === undefined ? this._activeId : data.convId ?? undefined;
    const created = !id;
    if (!id) {
      this._pendingNewConversation ??= this._store.create(this._pendingPersonaId ?? this.featureStore.get().activePersonaId).then((conversation) => conversation.id);
      id = await this._pendingNewConversation;
      this._activeId = id;
      await this._store.setActiveId(id);
    }
    if (this._deleting.has(id) || !this._store.has(id)) return;
    const convMeta = this._store.getMetadata(id);
    const effectiveModel = data.model ?? convMeta?.model ?? this.settingsManager.getSettings().model;
    const effectiveMode = data.mode ?? convMeta?.mode ?? this._currentMode;
    // The message returned to the composer is being sent again; its old offer no longer applies.
    if (this._checkpointPrompts.get(id)?.prompt.kind === "switch-failed") this._closeCheckpointPrompt(id);
    if (convMeta && (convMeta.model !== effectiveModel || convMeta.mode !== effectiveMode)) {
      await this._store.update(id, { model: effectiveModel, mode: effectiveMode });
    }
    // A chat created by this send has no record to have received its account pick yet.
    if (created && typeof data.oauthAccountId === "string") {
      await this._store.update(id, { oauthAccountId: data.oauthAccountId || undefined });
    }
    const item: QueuedMessage = { id: data.requestId || randomUUID(), text: data.text, attachments: data.attachments,
      model: effectiveModel, mode: effectiveMode, createdAt: Date.now(), status: "queued" };
    const enqueued = await this._store.enqueue(id, item);
    this._view?.webview.postMessage({ type: "requestAccepted", requestId: item.id, convId: id, created });
    this._sendConversations();
    if (enqueued && !this._queueActions.has(id)) {
      this._queuePaused.delete(id);
      void this._drainQueue(id);
    }
    this._sendWorkflowState();
  }

  private _drainQueue(id: string): Promise<void> {
    const current = this._queueWorkers.get(id);
    if (current) return current;
    // Start on a microtask only after the lock is installed.
    const worker = Promise.resolve().then(async () => {
      while (!this._disposed && !this._queuePaused.has(id) && !this._queueActions.has(id) && !this._deleting.has(id)) {
        const conversation = this._store.getMetadata(id);
        if (!conversation || conversation.archivedAt) break;
        const next = conversation.queue?.[0];
        // Unknown interrupted execution is never automatically replayed.
        if (!next || next.status !== "queued") break;
        const live = this._sessions.get(id);
        if (live) { await live.done; continue; }
        if (!next.continuation && !next.resume && !next.resume429 && !next.skipCheckpointRoute && await this._routeQueued(id, next) === "handled") break;
        await this._store.updateQueue(id, (queue) => queue.map((item) => item.id === next.id ? { ...item, status: "running", startedAt: Date.now(), error: undefined } : item));
        // Queue controls can arrive while the durable running claim is flushing.
        if (this._disposed || this._queuePaused.has(id) || this._queueActions.has(id)) {
          await this._store.updateQueue(id, queue => queue.map(item => item.id === next.id && item.status === "running" ? { ...item, status: "queued", startedAt: undefined } : item));
          break;
        }
        if (!this._store.getMetadata(id)?.queue?.some(item => item.id === next.id && item.status === "running")) continue;
        this._sendWorkflowState();
        let result: string | undefined;
        let failure: string | undefined;
        try {
          const prompt = next.resume && !next.resume429 ? `Continue this interrupted request. First reconcile the current files and conversation with work already completed. Do not blindly repeat commands or external side effects. Complete only the remaining work.\n\nOriginal request:\n${next.text}` : next.text;
          result = await this._handleMessage(prompt, next.attachments, { convId: id, model: next.model, mode: next.mode, runId: next.id, resumeFromCheckpoint: !!next.resume429, continuation: next.continuation });
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          logError("queue.run", error, { conversationId: id });
        }
        // Send now deliberately retires the old request before aborting it.
        // Its cancellation must not manufacture a recovery entry or pause the replacement.
        if (!this._store.getMetadata(id)?.queue?.some(item => item.id === next.id)) {
          this._sendWorkflowState();
          continue;
        }
        if (result === "finished") {
          // Persist completion and queue removal together; duplicate client delivery
          // cannot resurrect a completed request after the webview reconnects.
          const latest = this._store.get(id);
          if (latest) await this._store.update(id, { queue: (latest.queue ?? []).filter((item) => item.id !== next.id),
            runEvents: capRunEvents([...latest.runEvents ?? [], { runId: next.id, type: "queue.finished", at: Date.now() }]) });
          if (await this._consumeHandoff(id)) break;
        } else {
          await this._store.updateQueue(id, (queue) => queue.map((item) => item.id === next.id ? { ...item, status: result === "cancelled" ? "interrupted" : "failed", error: failure ?? (result === "cancelled" ? "Request stopped. Resume to continue remaining work." : "Request did not finish. Check the conversation before retrying.") } : item));
          this._queuePaused.add(id);
        }
        this._sendWorkflowState();
      }
    }).catch((error) => {
      this._queuePaused.add(id);
      logError("queue.persistence", error, { conversationId: id });
      this._view?.webview.postMessage({ type: "error", convId: id, message: "Unable to save the request queue. Execution was stopped to preserve recovery state." });
    }).finally(() => {
      this._queueWorkers.delete(id);
      // A request may arrive while the previous worker's last disk flush settles.
      const conversation = this._store.getMetadata(id);
      if (!this._disposed && !this._queuePaused.has(id) && !this._queueActions.has(id) && !this._deleting.has(id) && !conversation?.archivedAt && conversation?.queue?.[0]?.status === "queued") void this._drainQueue(id);
    });
    this._queueWorkers.set(id, worker);
    return worker;
  }

  private _queueAction(id: string, requestId: string, action: "remove" | "run" | "resume429" | "steer" | "up" | "down" | "edit", modelOverride?: string): Promise<void> {
    const previous = this._queueActions.get(id);
    const ready = previous ? previous.catch(() => {}) : this._workflowReady;
    const actionWork = ready.then(() => this._applyQueueAction(id, requestId, action, modelOverride)).finally(() => {
      if (action === "steer") {
        this._sendWorkflowState();
        this._view?.webview.postMessage({ type: "queueSteeringResult", convId: id, requestId,
          accepted: !!this._store.getMetadata(id)?.steeringQueue?.some(item => item.id === requestId) });
      }
    });
    this._queueActions.set(id, actionWork);
    return actionWork.finally(() => {
      if (this._queueActions.get(id) !== actionWork) return;
      this._queueActions.delete(id);
      if (!this._disposed && !this._queuePaused.has(id)) void this._drainQueue(id);
    });
  }

  /** A deliberate Stop retires the active request while preserving unsent follow-ups. */
  private _stopRun(id: string): Promise<void> {
    this._queuePaused.add(id);
    const previous = this._queueActions.get(id);
    const ready = previous ? previous.catch(() => {}) : this._workflowReady;
    const stopping = ready.then(async () => {
      this._queuePaused.add(id);
      const session = this._sessions.get(id);
      const conversation = this._store.get(id);
      const retired = conversation?.queue?.filter(item => item.status === "running") ?? [];
      // update() changes the in-memory queue synchronously, before abort cleanup
      // can classify this request as an unexpected interruption.
      const saved = retired.length && conversation ? this._store.update(id, {
        queue: (conversation.queue ?? []).filter(item => item.status !== "running"),
        runEvents: capRunEvents([...conversation.runEvents ?? [], ...retired.map(item => ({ runId: item.id, type: "queue.cancelled", at: Date.now() }))]),
      }) : Promise.resolve();
      this._cancelSession(id);
      await saved;
      this._sendWorkflowState();
      await session?.done;
      await this._queueWorkers.get(id);
    });
    this._queueActions.set(id, stopping);
    return stopping.finally(() => {
      if (this._queueActions.get(id) === stopping) this._queueActions.delete(id);
    });
  }

  private async _applyQueueAction(id: string, requestId: string, action: "remove" | "run" | "resume429" | "steer" | "up" | "down" | "edit", modelOverride?: string) {
    if (this._disposed || this._deleting.has(id)) return;
    const item = this._store.getMetadata(id)?.queue?.find((q) => q.id === requestId);
    if (!item) return;
    if (action === "edit") {
      if (item.status === "running") throw new Error("This request has already started. Stop it before editing.");
      const text = item.status === "queued" ? item.text : `Reconcile any already completed work before continuing this interrupted request:\n\n${item.text}`;
      const draft = { text, attachments: item.attachments ?? [] };
      const workspace = this._store.getWorkspaceState();
      const key = this.featureStore.get().perTabDrafts !== false ? id : "\u0000shared";
      // Save the draft before removing its source. If the host stops between the
      // writes, recovery retains both instead of losing the user's request.
      await this._store.setWorkspaceState({ drafts: { ...workspace.drafts, [key]: draft } });
      await this._store.updateQueue(id, (queue) => queue.filter((entry) => entry.id !== requestId));
      this._view?.webview.postMessage({ type: "queueDraft", convId: id, draft });
    } else if (action === "run" || action === "resume429") {
      if (item.status === "running") return;
      const is429 = action === "resume429";
      const nextModel = modelOverride || item.model;
      if (modelOverride && this._store.has(id)) {
        await this._store.update(id, { model: modelOverride });
        await this.settingsManager.saveSettings({ model: modelOverride });
        if (id === this._activeId) {
          this._view?.webview.postMessage({ type: "modelSelected", model: modelOverride });
        }
      }
      this._queuePaused.add(id);
      const current = this._sessions.get(id);
      const snapshot = this._store.get(id)!;
      const replaced = snapshot.queue?.find(entry => entry.status === "running" && entry.id !== requestId);
      if (replaced || current) {
        const retired = [...replaced ? [replaced] : [], ...snapshot.steeringQueue ?? []];
        // Save the deliberate replacement before aborting: a restart must not
        // offer to replay an action the user explicitly superseded.
        await this._store.update(id, { queue: [
          { ...item, model: nextModel, status: "queued", resume: is429 ? false : (item.status !== "queued" || item.resume), resume429: is429, error: undefined },
          ...(snapshot.queue ?? []).filter(entry => entry.id !== replaced?.id && entry.id !== requestId),
        ], steering: [], steeringQueue: [],
          runEvents: capRunEvents([...snapshot.runEvents ?? [], ...retired.map(entry => ({ runId: entry.id, type: "queue.superseded", at: Date.now() }))]) });
      }
      if (current && this._sessions.get(id) === current) { this._cancelSession(id); await current.done; }
      await this._queueWorkers.get(id);
      await this._store.updateQueue(id, (queue) => {
        const selected = queue.find((q) => q.id === requestId);
        if (!selected) return queue;
        return [{ ...selected, model: nextModel, status: "queued", resume: is429 ? false : (selected.status !== "queued" || selected.resume), resume429: is429, error: undefined }, ...queue.filter((q) => q.id !== requestId)];
      });
      this._queuePaused.delete(id);
    } else if (action === "steer") {
      if (item.status !== "queued") return;
      if (item.attachments?.length) throw new Error("Steering supports text messages. Use Send now for attached files.");
      await this._acceptSteering(id, item, true);
    } else {
      if (item.status === "running") throw new Error("Stop this request before changing its queue entry.");
      await this._store.updateQueue(id, (queue) => {
        if (action === "remove") return queue.filter((q) => q.id !== requestId);
        const index = queue.findIndex((q) => q.id === requestId);
        const other = index + (action === "up" ? -1 : 1);
        if (index >= 0 && other >= 0 && other < queue.length && queue[other].status !== "running") [queue[index], queue[other]] = [queue[other], queue[index]];
        return queue;
      });
    }
    // A card holding the request that just left the queue has nothing left to decide.
    const card = this._checkpointPrompts.get(id);
    if ((action === "remove" || action === "edit") && card?.prompt.kind === "cold-send" && card.item?.id === requestId) {
      this._closeCheckpointPrompt(id);
      this._queuePaused.delete(id);
    }
    this._sendWorkflowState();
  }

  private async _steerMessage(id: string, text: string) {
    if (!text?.trim()) return;
    await this._workflowReady;
    const convMeta = this._store.getMetadata(id);
    await this._acceptSteering(id, { id: randomUUID(), text, status: "queued", createdAt: Date.now(), model: convMeta?.model ?? this.settingsManager.getSettings().model, mode: convMeta?.mode ?? this._currentMode });
  }

  private async _acceptSteering(id: string, item: QueuedMessage, fromQueue = false) {
    const live = this._sessions.get(id);
    const conversation = this._store.get(id);
    if (!conversation || this._disposed || this._deleting.has(id)) return;
    if (!live || live.settled || live.abort.signal.aborted || this._queuePaused.has(id)) {
      // If completion won the race, the original queued request stays intact.
      if (!fromQueue) await this._submitMessage({ convId: id, ...item, requestId: item.id });
      return;
    }
    if (conversation.steeringQueue?.some(entry => entry.id === item.id)) return;
    await this._store.update(id, {
      queue: fromQueue ? (conversation.queue ?? []).filter(entry => entry.id !== item.id) : conversation.queue,
      steeringQueue: [...conversation.steeringQueue ?? [], item],
      runEvents: capRunEvents([...conversation.runEvents ?? [], { runId: item.id, type: "queue.steered", at: Date.now(), data: { text: item.text } }]),
    });
    if (this._sessions.get(id) !== live || live.settled || live.abort.signal.aborted) {
      await this._restorePendingSteering(id);
      if (!this._queuePaused.has(id)) void this._drainQueue(id);
      return;
    }
    this._view?.webview.postMessage({ type: "steeringAccepted", convId: id });
  }

  /** Undelivered guidance remains an ordinary queued message after a run ends. */
  private async _restorePendingSteering(id: string) {
    const conversation = this._store.getMetadata(id);
    if (!conversation?.steeringQueue?.length) return;
    const queue = conversation.queue ?? [];
    const ids = new Set(queue.map(item => item.id));
    await this._store.update(id, { steeringQueue: [], queue: [...queue, ...conversation.steeringQueue.filter(item => !ids.has(item.id)).map(item => ({ ...item, status: "queued" as const, error: undefined }))] });
    this._sendWorkflowState();
  }

  private async _setGoal(id: string | undefined, objective: string, tokenBudget?: number) {
    if (!objective?.trim()) throw new Error("Enter an objective for the goal.");
    if (tokenBudget !== undefined && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) throw new Error("Token budget must be a positive whole number.");
    if (!id) {
      const conversation = await this._store.create(this._pendingPersonaId ?? this.featureStore.get().activePersonaId);
      id = conversation.id;
      await this._selectConversation(id);
    }
    const existing = this._store.getMetadata(id)?.goal;
    if (this._sessions.has(id)) throw new Error("Wait for the active run to finish before starting a new goal.");
    if (existing && existing.status !== "complete") throw new Error("Complete the existing goal before replacing its objective.");
    await this._store.update(id, { goal: { objective: objective.trim(), status: "active", tokenBudget, tokensUsed: 0, updatedAt: Date.now() } });
    this._sendWorkflowState();
    await this._submitMessage({ convId: id, text: objective.trim() });
  }

  private async _setGoalStatus(id: string, status: GoalStatus) {
    if (!["active", "paused", "blocked", "budgetLimited", "complete"].includes(status)) throw new Error("Invalid goal status.");
    const goal = this._store.getMetadata(id)?.goal;
    if (!goal) return;
    if (status === "active" && goal.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget) throw new Error("This goal has reached its token budget.");
    await this._store.update(id, { goal: { ...goal, status, updatedAt: Date.now() } });
    if (status !== "active") { this._queuePaused.add(id); this._cancelSession(id); }
    this._sendWorkflowState();
    if (status === "active" && goal.status !== "active") {
      const next = this._store.getMetadata(id)?.queue?.[0];
      if (next) await this._queueAction(id, next.id, "run");
      else await this._submitMessage({ convId: id, text: `Resume the goal: ${goal.objective}. Inspect the current task state and complete the remaining work.` });
    }
  }

  public async startReview(target?: ReviewTarget): Promise<void> {
    const workspaceRoot = this._activeId ? this._store.getMetadata(this._activeId)?.workspaceRoot : undefined;
    if (!target) {
      const selection = await vscode.window.showQuickPick([
        { label: "Uncommitted changes", value: "uncommitted" }, { label: "Compare with a branch", value: "baseBranch" },
        { label: "Review a commit", value: "commit" }, { label: "Custom review", value: "custom" },
      ], { placeHolder: "Choose the scope of the code review" });
      if (!selection) return;
      if (selection.value === "uncommitted") target = { type: "uncommitted" };
      else {
        const value = await vscode.window.showInputBox({ prompt: selection.value === "baseBranch" ? "Base branch" : selection.value === "commit" ? "Commit hash or reference" : "Review instructions" });
        if (!value?.trim()) return;
        target = selection.value === "baseBranch" ? { type: "baseBranch", branch: value.trim() } : selection.value === "commit" ? { type: "commit", commit: value.trim() } : { type: "custom", instructions: value.trim() };
      }
    }
    if (!["uncommitted", "baseBranch", "commit", "custom"].includes(target.type)) throw new Error("Invalid review target.");
    const conversation = await this._store.create();
    await this._store.update(conversation.id, { title: "Code review", reviewTarget: target, workspaceRoot });
    await vscode.commands.executeCommand("ocursor.chatView.focus");
    await this._selectConversation(conversation.id);
    await this._submitMessage({ convId: conversation.id, text: reviewInstructions(target), mode: "ask" });
  }

  public async implementTodo(uri?: vscode.Uri, line?: number): Promise<void> {
    // From the command palette there are no CodeLens arguments: use the cursor.
    if (!uri || typeof line !== "number") {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== "file") {
        void vscode.window.showInformationMessage("OpenCursor: place the cursor on a TODO comment, or use the \"Implement with OpenCursor\" CodeLens.");
        return;
      }
      uri = editor.document.uri;
      line = editor.selection.active.line;
    }
    const document = await vscode.workspace.openTextDocument(uri);
    if (line < 0 || line >= document.lineCount) return;
    const text = document.lineAt(line).text.trim();
    await this.newChat();
    await this._submitMessage({ text: `Implement the TODO at ${vscode.workspace.asRelativePath(uri, false)}:${line + 1}:\n${text}\n\nInspect the surrounding code and relevant tests before editing, and verify the change.`, mode: "agent" });
  }

  /**
   * Convert pasted text into a @code mention when it matches an open project file.
   * Only scans open documents, not the whole workspace on disk.
   */
  private _resolvePastedCode(text: string): HostMentionItem | undefined {
    const needle = text.replace(/\r\n/g, "\n").trim();
    // Too short to be a meaningful code reference.
    if (needle.length < 8 || !needle.includes("\n") && needle.length < 24) return undefined;
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme !== "file" || doc.isUntitled) continue;
      const idx = doc.getText().replace(/\r\n/g, "\n").indexOf(needle);
      if (idx === -1) continue;
      const rel = vscode.workspace.asRelativePath(doc.uri, false);
      // Outside the workspace (asRelativePath returns the full path unchanged).
      if (rel === doc.uri.fsPath) continue;
      const before = doc.getText().replace(/\r\n/g, "\n").slice(0, idx);
      const start = before.split("\n").length;
      const end = start + needle.split("\n").length - 1;
      return {
        kind: "code",
        path: `${rel}:${start}-${end}`,
        name: `${rel.split("/").pop()}:${start}-${end}`,
        detail: rel,
      };
    }
    return undefined;
  }

  /** Ctrl+L: insert the current editor selection as a @code mention in the composer. */
  public addSelectionToChat() {
    const ed = vscode.window.activeTextEditor;
    if (!ed) return;
    const sel = ed.selection;
    const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
    // Empty selection → mention the whole file.
    const mention: HostMentionItem = sel.isEmpty
      ? { kind: "file", path: rel, name: rel.split("/").pop() || rel }
      : {
          kind: "code",
          path: `${rel}:${sel.start.line + 1}-${sel.end.line + 1}`,
          name: `${rel.split("/").pop()}:${sel.start.line + 1}-${sel.end.line + 1}`,
          detail: rel,
        };
    this._insertMentions([mention]);
  }

  /**
   * Explorer / editor-tab context menu: mention files and folders in the composer.
   * Stands in for drag-and-drop, which VS Code doesn't deliver from the Explorer into webviews.
   */
  public async addResourcesToChat(uris: vscode.Uri[]) {
    const mentions: HostMentionItem[] = [];
    for (const uri of uris) {
      if (uri.scheme !== "file") continue;
      let isDir = false;
      try {
        isDir = ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) !== 0;
      } catch { continue; }
      const rel = vscode.workspace.asRelativePath(uri, false);
      mentions.push({ kind: isDir ? "folder" : "file", path: rel, name: rel.split(/[\\/]/).pop() || rel });
    }
    if (mentions.length) this._insertMentions(mentions);
  }

  private _insertMentions(mentions: HostMentionItem[]) {
    // A freshly created webview cannot receive messages until it reports ready.
    for (const mention of mentions) {
      if (this._view && this._webviewReady) void this._view.webview.postMessage({ type: "insertMention", mention });
      else this._pendingMentions.push(mention);
    }
    void vscode.commands.executeCommand("ocursor.chatView.focus");
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ) {
    this._view = webviewView;
    this._webviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: webviewResourceRoots(this.context.extensionUri),
    };

    webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

    // Keep the webview's pending-changes bar in sync with the store.
    const sub = pendingChanges.onChange(() => this._sendPendingChanges());
    // Live-refresh personas / provider availability when settings change.
    let modelSources = this._modelSourcesKey();
    const cfgSub = this.featureStore.onDidChange(() => {
      this._sendConfigState();
      // Only provider/key changes need the network; other settings (enabled
      // models, options, UI prefs, MCP…) re-render from the fetched cache.
      const sources = this._modelSourcesKey();
      if (sources !== modelSources) { modelSources = sources; void this._handleFetchModels(); }
      else this._publishFetched(this._fetchedCache || []);
      this._reevaluatePendingApprovals();
    });
    // Refresh the picker when OAuth accounts connect/disconnect.
    const oauthSub = oauth.onOAuthStatus(() => {
      this._sendConfigState();
      void this._handleFetchModels();
    });
    // Re-resolve file icons when the user switches icon themes.
    const iconSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("workbench.iconTheme")) invalidateFileIconCache();
      // The docked history panel follows the sidebar's edge of the window.
      if (e.affectsConfiguration("workbench.sideBar.location") || e.affectsConfiguration("ocursor.historyPanel.side")) this._sendConfigState();
    });
    webviewView.onDidDispose(() => {
      if (this._view === webviewView) { this._view = undefined; this._webviewReady = false; }
      sub();
      cfgSub.dispose();
      oauthSub.dispose();
      iconSub.dispose();
    });

    webviewView.webview.onDidReceiveMessage(async (data) => {
      const conversationId = data.convId ?? this._activeId;
      await withWorkspaceRoot(conversationId ? this._store.getMetadata(conversationId)?.workspaceRoot : undefined, async () => {
      try {
      switch (data.type) {
        case "ready":
          await this._sendInitialState();
          this._webviewReady = true;
          for (const mention of this._pendingMentions.splice(0)) this._view?.webview.postMessage({ type: "insertMention", mention });
          // Model listing hits the network (up to 30 s per provider); it must not
          // hold back readiness, or Add to Chat mentions stay queued until it ends.
          this._postCheckpointPrompts();
          await this._handleFetchModels();
          break;
        case "sendMessage":
          if (data.fromIndex == null) {
            await this._submitMessage(data);
          } else await this._handleMessage(data.text, data.attachments, {
            convId: data.convId,
            fromIndex: data.fromIndex,
            model: data.model,
            mode: data.mode,
            revertFiles: data.revertFiles,
          });
          break;
        case "updateChatWorkspace":
          await this._store.setWorkspaceState(data.state as Partial<ChatWorkspaceState>);
          break;
        case "queueAction":
          if ((data.action === "run" || data.action === "resume429") && typeof data.convId === "string") {
            const account = this._accountChoice(data.account);
            if (account !== undefined) await this._setConversationAccount(data.convId, account, true);
          }
          await this._queueAction(data.convId, data.id, data.action, typeof data.model === "string" && data.model ? data.model : undefined);
          break;
        case "steerMessage":
          await this._steerMessage(data.convId, data.text);
          break;
        case "forkConversation": {
          const live = this._sessions.get(data.id);
          if (live) throw new Error("Wait for the active run to finish before forking its conversation.");
          const fork = await this._store.fork(data.id, this._forkSnapshot(data.id, data.atIndex));
          await this._selectConversation(fork.id);
          break;
        }
        case "copyConversationId":
          if (typeof data.id === "string" && this._store.has(data.id)) {
            await vscode.env.clipboard.writeText(data.id);
            void vscode.window.showInformationMessage(`Copied conversation ID: ${data.id}`);
          }
          break;
        case "archiveConversation":
          if (this._sessions.has(data.id)) throw new Error("Stop the active run before archiving this conversation.");
          await this._store.update(data.id, { archivedAt: data.archived === false ? undefined : Date.now() });
          if (data.archived !== false) this._closeCheckpointPrompt(data.id);
          if (this._activeId === data.id && data.archived !== false) await this._newConversation();
          this._sendConversations();
          break;
        case "pinConversation":
          await this._store.update(data.id, { pinnedAt: data.pinned === false ? undefined : Date.now() });
          this._sendConversations();
          break;
        case "searchConversations":
          this._view?.webview.postMessage({ type: "conversationSearchResults", requestId: data.requestId, list: this._store.list({ archived: data.archived === true, query: String(data.query ?? "") }) });
          break;
        case "setGoal":
          await this._setGoal(data.convId, data.objective, data.tokenBudget);
          break;
        case "setGoalStatus":
          await this._setGoalStatus(data.convId, data.status);
          break;
        case "startReview":
          await this.startReview(data.target);
          break;
        case "createWorktreeConversation": {
          const root = findWorkspaceRoot();
          if (!root) throw new Error("Open a folder before creating a worktree conversation.");
          const worktree = await createConversationWorktree(root, path.join(this.context.globalStorageUri.fsPath, "worktrees"), data.title);
          const conversation = await this._store.create();
          await this._store.update(conversation.id, { title: `Worktree: ${worktree.branch}`, workspaceRoot: worktree.path });
          await this._selectConversation(conversation.id);
          break;
        }
        case "continueRun":
          // "Continue" button after hitting the step limit. Optionally flips
          // the global Auto Continue setting first.
          if (data.always) await this.featureStore.set({ autoContinue: true });
          await this._handleMessage("Continue", undefined, { convId: data.convId, model: data.model, mode: data.mode });
          break;
        case "resumeQuotaWait":
          await this._resumeQuotaWait(data.convId ?? this._activeId, {
            callId: typeof data.callId === "string" ? data.callId : undefined,
            model: typeof data.model === "string" && data.model ? data.model : undefined,
            account: this._accountChoice(data.account),
          });
          break;
        case "resolveCompaction": {
          const callId = typeof data.callId === "string" && data.callId ? data.callId : undefined;
          const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
          this._resolveCompaction(data.convId, callId, data.action === "trim"
            ? { action: "trim" }
            : { action: "retry", model: text(data.model), thinkingLevel: text(data.thinkingLevel) });
          break;
        }
        case "resumeCheckpoint":
          await this._resumeCheckpoint(data.convId ?? this._activeId, {
            callId: typeof data.callId === "string" ? data.callId : undefined,
            model: typeof data.model === "string" && data.model ? data.model : undefined,
            account: this._accountChoice(data.account),
          });
          break;
        case "estimateResend": {
          const estimate = typeof data.convId === "string" && Number.isInteger(data.index)
            ? this._estimateResend(data.convId, data.index, String(data.text ?? "")) : undefined;
          this._view?.webview.postMessage({ type: "resendEstimate", requestId: data.requestId, ...(estimate ?? { tokens: 0, cacheWarm: false, changes: 0, missing: true }) });
          break;
        }
        case "editPrevious":
          await this._editPrevious(data);
          break;
        case "revertToMessage": {
          if (this._activeId && this._store.has(this._activeId)) {
            const convId = this._activeId;
            const session = this._sessions.get(convId);
            if (session) { this._cancelSession(convId); await session.done; }
            if (data.revertFiles) await pendingChanges.rejectAll({ conversationId: convId, fromTurnIndex: data.index });
            await this._truncateConversation(convId, data.index);
            this._sendConversations();
          }
          break;
        }
        case "browseAttachments":
          await this._browseAttachments();
          break;
        case "openSettings":
          vscode.commands.executeCommand("ocursor.openSettings", data.section);
          break;
        case "setApprovalPreset":
          await this._setApprovalPreset(data.preset);
          break;
        case "openBrowserTab":
          vscode.commands.executeCommand("simpleBrowser.show", isWebUrl(data.url) ? data.url : "https://www.google.com");
          break;
        case "exportConversation": {
          const conv = this._store.get(data.convId || this._activeId || "");
          if (!conv) break;
          const safe = (conv.title || "conversation").replace(/[^\w-]+/g, "_").slice(0, 60);
          const target = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.joinPath(vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir()), `${safe}.json`),
            filters: { JSON: ["json"] },
          });
          if (!target) break;
          await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(conv, null, 2), "utf8"));
          vscode.window.showInformationMessage(`Exported conversation to ${target.fsPath}`);
          break;
        }
        case "newConversation":
          await this._newConversation(data.personaId);
          break;
        case "setPersona":
          await this._setPersona(data.personaId);
          break;
        case "selectConversation":
          await this._selectConversation(data.id);
          break;
        case "deleteConversation":
          await this._deleteConversation(data.id);
          break;
        // The host owns every transcript (live and stored). The webview never
        // persists turns: its copy may be partial after a reload, and a late
        // snapshot would overwrite a background run's saved result.
        case "setModelOutputEditing": {
          const id = typeof data.convId === "string" ? data.convId : undefined;
          if (!id || !this._store.getMetadata(id)) break;
          await this._store.update(id, { allowModelOutputEdits: data.enabled === true });
          this._sendConversations();
          break;
        }
        case "editModelOutput":
          await this._editModelOutput(data);
          break;
        case "cancelRun": {
          const id = data.convId ?? this._activeId;
          if (id) await this._stopRun(id);
          break;
        }
        case "setPause":
          this._setPaused(data.convId, data.paused === true);
          break;
        case "cancelSubagent":
          // callId is globally unique; abort tool/subagent and settle the card now.
          for (const [cid, s] of this._sessions) {
            const a = s.subagentAborts.get(data.callId);
            // Fire abort first so withToolTimeout(signal) rejects immediately.
            if (a) {
              try { a(); } catch { /* ignore */ }
              // Keep handler until tool loop observes abort (Delete/Read may still be mid-IO).
              // Re-register a no-op-safe re-fire; delete after settle event below.
            }
            // Mark card settled immediately so spinner stops even if the worker
            // never emits a terminal event (timeout / hung process / missing path).
            let hit = false;
            let toolName = "Tool";
            const timedOut = data.reason === "timeout";
            s.turns = s.turns.map((turn) => {
              if (turn.role !== "assistant") return turn;
              let changed = false;
              const blocks = turn.blocks.map((b) => {
                if (b.kind !== "tool" || b.callId !== data.callId) return b;
                toolName = b.name;
                // Always force-settle on cancel/timeout so EDIT/Delete stop spinning.
                if (b.status === "running" || b.subStatus === "running" || timedOut || data.reason === "user") {
                  hit = true;
                  changed = true;
                  const subStatus =
                    b.name === "Task" || b.name === "task" || b.subStatus
                      ? (timedOut ? ("error" as const) : ("cancelled" as const))
                      : b.subStatus;
                  // TodoWrite/Read: use "completed" instead of "error" to avoid red X
                  const isTodo = b.name === "TodoWrite" || b.name === "TodoRead"
                    || b.name === "todo_write" || b.name === "todo_read";
                  return {
                    ...b,
                    status: isTodo ? "completed" as const : "error" as const,
                    result:
                      b.result ||
                      (isTodo ? "(todos: cancelled)" :
                        timedOut
                        ? `(timeout after ${Math.round((b.timeoutMs || 0) / 1000)}s)`
                        : "(cancelled)"),
                    subStatus,
                  };
                }
                return b;
              });
              return changed ? { ...turn, blocks } : turn;
            });
            if (!hit && !a) continue;
            if (a) s.subagentAborts.delete(data.callId);
            this._persistTurnsNow(cid, s);
            const resultMsg = timedOut
              ? `(timeout after tool budget)`
              : "(cancelled)";
            // TodoWrite/Read: cancel/timeout should NOT show red X in UI.
            // The "(cancelled)" string doesn't match parseTodos patterns, so
            // status "error" + empty parse = red X + "(no todos)" which stops
            // processing visually. Use "completed" for TodoWrite/Read.
            const isTodo = toolName === "TodoWrite" || toolName === "TodoRead"
              || toolName === "todo_write" || toolName === "todo_read";
            this._view?.webview.postMessage({
              type: "agentEvent",
              convId: cid,
              event: {
                type: "tool-call-completed",
                callId: data.callId,
                name: toolName,
                status: isTodo ? "completed" : "error",
                result: isTodo ? "(todos: cancelled)" : resultMsg,
              },
            });
            if (toolName === "Task" || toolName === "task") {
              this._view?.webview.postMessage({
                type: "agentEvent",
                convId: cid,
                event: {
                  type: "subagent-event",
                  callId: data.callId,
                  event: { type: "run-status", status: timedOut ? "error" : "cancelled" },
                },
              });
            }
            break;
          }
          break;
        case "resolveApproval":
          await this._resolveApproval(data);
          break;
        case "answerQuestion":
          this._answerQuestion(data.callId, data.answers || {});
          break;
        case "setMode": {
          this._currentMode = data.mode;
          const targetId = typeof data.convId === "string" ? data.convId : this._activeId;
          if (targetId && this._store.has(targetId)) {
            await this._store.update(targetId, { mode: data.mode });
          }
          break;
        }
        case "setActiveTeams":
          await this.featureStore.set({ activeTeamIds: data.teamIds });
          break;
        case "setRefineModel":
          await this.featureStore.set({ refineModel: String(data.model ?? "") });
          break;
        case "refinePrompt":
          void this._refinePrompt(String(data.requestId ?? ""), String(data.text ?? ""), String(data.fallbackModel ?? ""));
          break;
        case "cancelRefine":
          this._refineAbort?.abort();
          break;
        case "fetchModels":
          await this._handleFetchModels();
          break;
        case "selectModel": {
          const model = String(data.model ?? "");
          await this.settingsManager.saveSettings({ model });
          const targetId = typeof data.convId === "string" ? data.convId : this._activeId;
          if (targetId && this._store.has(targetId)) {
            await this._store.update(targetId, { model });
          }
          break;
        }
        case "selectAccount": {
          const account = this._accountChoice(data.accountId);
          const targetId = typeof data.convId === "string" ? data.convId : this._activeId;
          if (account !== undefined && targetId) await this._setConversationAccount(targetId, account, false);
          break;
        }
        case "saveModelOptions": {
          const features = this.featureStore.get();
          await this.featureStore.set({ modelOptions: { ...features.modelOptions, [this._optionsKeyFor(data.modelId)]: data.options as ModelOption[] } });
          await this._handleFetchModels();
          break;
        }
        case "resetModelOptions": {
          const features = this.featureStore.get();
          const next = { ...features.modelOptions };
          delete next[this._optionsKeyFor(data.modelId)];
          delete next[stripModelScope(data.modelId)]; // legacy shared record
          await this.featureStore.set({ modelOptions: next });
          await this._handleFetchModels();
          break;
        }
        case "openFile":
          await this._openFile(data.path, data.startLine, data.endLine, typeof data.convId === "string" ? data.convId : undefined);
          break;
        case "openCheckpoint":
          if (typeof data.path === "string") await this._openFile(data.path);
          break;
        case "createCheckpoint":
          void this.createCheckpoint(typeof data.convId === "string" ? data.convId : undefined);
          break;
        case "setCheckpointDisabled":
          void this._setCheckpointDisabled(typeof data.convId === "string" ? data.convId : undefined, data.path, data.disabled === true)
            .catch(error => logError("checkpoint.disable", error));
          break;
        case "subagentCheckpointDecision":
          void this._resolveSubagentCheckpoint(typeof data.convId === "string" ? data.convId : undefined, data.id, {
            choice: data.choice,
            model: typeof data.model === "string" && data.model ? data.model : undefined,
            account: this._accountChoice(data.account),
          }).catch(error => logError("subagent.checkpoint-decision", error, { conversationId: data.convId }));
          break;
        case "checkpointDecision":
          void this._resolveCheckpointPrompt(typeof data.convId === "string" ? data.convId : undefined, {
            choice: data.choice,
            model: typeof data.model === "string" && data.model ? data.model : undefined,
            account: this._accountChoice(data.account),
          }).catch(error => logError("checkpoint.decision", error, { conversationId: data.convId }));
          break;
        case "getFileIcon": {
          const icon = resolveFileIcon(data.filename);
          this._view?.webview.postMessage({ type: "fileIcon", filename: data.filename, icon });
          break;
        }
        case "searchFiles":
          await this._searchFiles(data.query, data.requestId);
          break;
        case "searchMentions":
          await this._searchMentions(data.kind, data.query, data.requestId);
          break;
        case "openMention":
          await this._openMention(data.kind, data.path);
          break;
        case "resolvePastedCode":
          this._view?.webview.postMessage({
            type: "pasteResolved",
            requestId: data.requestId,
            mention: this._resolvePastedCode(data.text),
          });
          break;
        case "acceptChange":
          if (this._activeId) await pendingChanges.accept(data.path, { conversationId: this._activeId });
          break;
        case "rejectChange":
          if (this._activeId) await pendingChanges.reject(data.path, { conversationId: this._activeId });
          break;
        case "acceptAllChanges":
          if (this._activeId) await pendingChanges.acceptAll({ conversationId: this._activeId });
          break;
        case "rejectAllChanges":
          if (this._activeId) await pendingChanges.rejectAll({ conversationId: this._activeId });
          break;
        case "diffChange":
          await this._showDiff(data.path);
          break;
        case "logError":
          SidebarProvider.log.appendLine(`[${new Date().toISOString()}] [webview] ${data.message}`);
          if (data.info) SidebarProvider.log.appendLine(data.info);
          break;
        case "openLog":
          SidebarProvider.log.show(true);
          break;
      }
      } catch (error) {
        logError("sidebar.action", error, { action: data.type });
        const message = error instanceof Error ? error.message : String(error);
        vscode.window.showErrorMessage(`OpenCursor: ${message}`);
        this._view?.webview.postMessage({ type: "error", convId: data.convId ?? this._activeId, message });
      }
      });
    });
  }

  /**
   * Webview-supplied paths may only open local files in the workspace (or a
   * conversation's worktree), extension storage, or files with tracked agent
   * edits. UNC / network paths are refused before any file system access.
   */
  private _openablePath(input: string, convId?: string): string {
    if (typeof input !== "string" || /^(?:\\\\|\/\/)/.test(input.trim())) throw new Error("network paths cannot be opened from chat");
    const resolved = safePath(input);
    if (/^(?:\\\\|\/\/)/.test(resolved)) throw new Error("network paths cannot be opened from chat");
    const roots = [
      ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
      ...this._store.listMetadata().flatMap((conversation) => conversation.workspaceRoot ? [conversation.workspaceRoot] : []),
      findWorkspaceRoot(), this.context.globalStorageUri?.fsPath, this.context.storageUri?.fsPath,
    ].filter((root): root is string => !!root);
    const inside = roots.some((root) => {
      const relative = path.relative(path.resolve(root), resolved);
      return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    });
    if (!inside && !pendingChanges.has(resolved) && !this._touchedByAgent(resolved, convId)) throw new Error("the path is outside the workspace");
    return resolved;
  }

  /** True when the agent itself read or wrote this exact path in the conversation (live run first, then saved). */
  private _touchedByAgent(resolved: string, convId = this._activeId ?? undefined): boolean {
    if (!convId) return false;
    const turns = this._sessions.get(convId)?.turns ?? this._store.get(convId)?.turns;
    for (const touched of agentTouchedPaths(turns)) {
      try { if (safePath(touched) === resolved) return true; } catch { /* unusable path */ }
    }
    return false;
  }

  /** Save a user edit of assistant text or reasoning to the transcript and the model history. */
  private async _editModelOutput(data: Partial<ModelOutputEdit> & { convId?: string }) {
    const id = typeof data.convId === "string" ? data.convId : undefined;
    const conversation = id ? this._store.get(id) : undefined;
    if (!id || !conversation) throw new Error("Conversation no longer exists.");
    // Steering updates are the user's own words, editable like their messages;
    // changing the model's output still needs the per-conversation opt-in.
    if (data.kind !== "steering" && !conversation.allowModelOutputEdits) throw new Error("Turn on \"Allow editing model output\" for this conversation first.");
    if (this._sessions.has(id) || this._queueWorkers.has(id)) throw new Error("Wait for the active run to finish before editing it.");
    if (!Number.isSafeInteger(data.turnIndex) || !Number.isSafeInteger(data.blockIndex) || (data.kind !== "text" && data.kind !== "thinking" && data.kind !== "steering")
      || typeof data.text !== "string" || typeof data.previousText !== "string") throw new Error("Invalid edit.");
    const result = applyModelOutputEdit(conversation.turns, conversation.steps, conversation.contextState, {
      turnIndex: data.turnIndex!, blockIndex: data.blockIndex!, kind: data.kind, previousText: data.previousText, text: data.text,
    });
    await this._store.update(id, { turns: result.turns, steps: result.steps, contextState: result.contextState });
    this._view?.webview.postMessage({ type: "modelOutputEdited", convId: id, turns: result.turns });
    if (!result.historyUpdated) void vscode.window.showInformationMessage("OpenCursor: the edit is shown in the chat, but this part of the conversation was already summarized for the model, so the model will keep seeing the summary.");
  }

  /** Line counts per changed file; every agent edit re-sends the bar, but only edited files need a new diff. */
  private _changeStats = new Map<string, { before: string; after: string; previewOnly?: boolean; added: number; removed: number }>();
  private _sendPendingChanges() {
    if (!this._view) return;
    const stats = new Map<string, { before: string; after: string; previewOnly?: boolean; added: number; removed: number }>();
    const scope = this._activeId ? { conversationId: this._activeId } : undefined;
    const changes = (scope ? pendingChanges.list(scope) : []).map((c) => {
      let stat = this._changeStats.get(c.path);
      if (!stat || stat.before !== c.before || stat.after !== c.after || stat.previewOnly !== c.previewOnly) {
        let added = 0;
        let removed = 0;
        for (const h of c.previewOnly ? [] : computeHunks(c.before, c.after)) {
          added += h.afterLines.length;
          removed += h.beforeLines.length;
        }
        stat = { before: c.before, after: c.after, previewOnly: c.previewOnly, added, removed };
      }
      stats.set(c.path, stat);
      // Latest turn that edited this file; matches the store's fromTurnIndex rule
      // (unowned edits count as -1) so the webview only offers to revert files
      // a message-level revert would actually touch.
      const lastTurn = Math.max(-1, ...pendingChanges.snapshots(c.path, scope).map((s) => s.owner?.turnIndex ?? -1));
      return { path: c.path, existedBefore: c.existedBefore, added: stat.added, removed: stat.removed, lastTurn };
    });
    this._changeStats = stats;
    this._view.webview.postMessage({ type: "pendingChanges", changes });
  }

  /**
   * Open the real file for in-place review: changed lines are highlighted and
   * each agent block gets Accept/Reject lenses, so no diff picker is needed.
   */
  private async _showDiff(relPath: string) {
    if (!pendingChanges.get(relPath)) {
      await this._openFile(relPath);
      return;
    }
    try {
      await vscode.commands.executeCommand("ocursor.openChangedFile", relPath);
    } catch (err: any) {
      logError("ui.open-changed-file", err, { path: relPath });
      await this._openFile(relPath);
    }
  }

  /** Fuzzy file/folder search for @-mentions in the composer. */
  private async _searchFiles(query: string, requestId: number) {
    // Same scorer + scan cache as FileSearch / categorized @-mentions.
    let items: { path: string; name: string; kind: "file" | "folder" }[] = [];
    try {
      const hits = await searchFilesAndFolders(query, 30);
      items = hits
        .filter((h) => h.kind === "file" || h.kind === "folder")
        .map((h) => ({ path: h.path, name: h.name, kind: h.kind as "file" | "folder" }));
    } catch {
      items = [];
    }
    this._view?.webview.postMessage({ type: "fileSearchResults", requestId, items });
  }

  /** Categorized @-mention search. */
  private async _searchMentions(kind: string, query: string, requestId: number) {
    let items: HostMentionItem[] = [];
    try {
      switch (kind) {
        case "files":
          items = await searchFilesAndFolders(query);
          break;
        case "code":
          items = await searchCode(query);
          break;
        case "docs":
          items = searchDocSources(this.featureStore.get().docSources ?? [], query);
          break;
        case "git":
          items = await searchCommits(query);
          break;
        case "terminals":
          items = searchTerminals(query);
          break;
        case "rules":
          items = await searchRules(query);
          break;
        case "skills":
          items = await searchSkills(query);
          break;
        case "chats": {
          const q = (query || "").toLowerCase();
          items = this._store
            .list()
            .filter((c) => !q || c.title.toLowerCase().includes(q))
            .slice(0, 15)
            .map((c) => ({ kind: "composer" as const, path: c.id, name: c.title, detail: "past chat" }));
          break;
        }
        case "branch":
          items = [branchDiffItem()];
          break;
        case "link":
          items = /^https?:\/\//.test(query) ? [{ kind: "link", path: query, name: query, detail: "fetch page" }] : [];
          break;
      }
    } catch {
      items = [];
    }
    this._view?.webview.postMessage({ type: "mentionSearchResults", requestId, kind, items });
  }

  /** Click on a mention pill: open/select the mentioned object. */
  private async _openMention(kind: string, p: string) {
    try {
      switch (kind) {
        case "code": {
          const m = /^(.+):(\d+)-(\d+)$/.exec(p);
          if (m) await this._openFile(m[1], Number(m[2]), Number(m[3]));
          else await this._openFile(p);
          break;
        }
        case "folder": {
          const uri = vscode.Uri.file(this._openablePath(p));
          await vscode.commands.executeCommand(vscode.workspace.getWorkspaceFolder(uri) ? "revealInExplorer" : "revealFileInOS", uri);
          break;
        }
        case "terminal": {
          const t = vscode.window.terminals.find((t) => t.name === p);
          t ? t.show() : vscode.window.showWarningMessage(`OpenCursor: terminal "${p}" not found`);
          break;
        }
        case "rule":
          await this._openFile(`.cursor/rules/${p}`);
          break;
        case "composer":
          await this._selectConversation(p);
          break;
        case "doc": {
          const doc = (this.featureStore.get().docSources ?? []).find((d) => d.id === p);
          if (doc && isWebUrl(doc.url)) await vscode.env.openExternal(vscode.Uri.parse(doc.url));
          break;
        }
        case "link":
          if (!isWebUrl(p)) throw new Error("only http and https links can be opened");
          await vscode.env.openExternal(vscode.Uri.parse(p));
          break;
        case "git": {
          // Show the commit in a readonly virtual doc.
          const { spawn } = await import("child_process");
          const root = findWorkspaceRoot();
          if (!root) break;
          const out = await new Promise<string>((res) => {
            const c = spawn("git", ["show", p], { cwd: root });
            let o = "";
            c.stdout.on("data", (d) => (o += d));
            c.on("error", () => res(""));
            c.on("close", () => res(o));
          });
          if (out) {
            const doc = await vscode.workspace.openTextDocument({ content: out, language: "diff" });
            await vscode.window.showTextDocument(doc, { preview: true });
          }
          break;
        }
        case "branch_diff":
          await vscode.commands.executeCommand("workbench.view.scm");
          break;
        case "skill": {
          // User skills live outside the workspace, so open only a discovered SKILL.md.
          const skill = await findSkill({ name: "", path: p });
          if (skill) await vscode.window.showTextDocument(vscode.Uri.file(skill.path), { preview: true });
          break;
        }
        default:
          await this._openFile(p);
      }
    } catch (e: any) {
      SidebarProvider.log.appendLine(`[openMention] ${kind} ${p}: ${e?.message || e}`);
    }
  }

  private async _openFile(relPath: string, startLine?: number, endLine?: number, convId?: string) {
    if (!relPath) {
      return;
    }
    try {
      // Use the same resolver as tools so model-facing `/workspace/...` paths
      // become this workspace on Windows instead of the nonexistent C:\workspace.
      const uri = vscode.Uri.file(this._openablePath(relPath, convId));
      // Race open so a missing/network path cannot hang the extension host forever.
      let doc: vscode.TextDocument;
      try {
        doc = await Promise.race([
          vscode.workspace.openTextDocument(uri),
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("timed out opening file (path missing or unreachable)")), 5_000),
          ),
        ]);
      } catch (err: any) {
        // Binary files (images, PDFs) can't be text documents; let VS Code pick a viewer.
        if (/binary|cannot be opened as text/i.test(String(err?.message || err))) {
          await vscode.commands.executeCommand("vscode.open", uri);
          return;
        }
        throw err;
      }
      const editor = await vscode.window.showTextDocument(doc, { preview: true });
      if (startLine) {
        const s = Math.max(0, startLine - 1);
        const e = Math.max(s, (endLine ?? startLine) - 1);
        const endChar = doc.lineAt(Math.min(e, doc.lineCount - 1)).text.length;
        const range = new vscode.Range(s, 0, Math.min(e, doc.lineCount - 1), endChar);
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      }
    } catch (err: any) {
      logError("ui.open-file", err, { path: relPath });
      vscode.window.showErrorMessage(`OpenCursor: Could not open ${relPath}: ${err?.message || err}`);
    }
  }

  private _conversationModelAndMode(conv?: { model?: string; mode?: Mode; turns?: Turn[] }): { selectedModel: string; mode: Mode } {
    const settings = this.settingsManager.getSettings();
    let lastTurnModel: string | undefined;
    let lastTurnMode: Mode | undefined;
    if (conv?.turns?.length) {
      for (let i = conv.turns.length - 1; i >= 0; i--) {
        const t = conv.turns[i];
        if (t.role === "user") {
          if (!lastTurnModel && t.model) lastTurnModel = t.model;
          if (!lastTurnMode && t.mode) lastTurnMode = t.mode as Mode;
          if (lastTurnModel && lastTurnMode) break;
        }
      }
    }
    return {
      selectedModel: conv?.model || lastTurnModel || settings.model,
      mode: conv?.mode || lastTurnMode || this._currentMode,
    };
  }

  private async _sendInitialState() {
    await this._workflowReady;
    // Resolve active conversation (or leave empty until first message).
    this._activeId = this._store.getActiveId();
    if (this._activeId && !this._store.has(this._activeId)) {
      this._activeId = undefined;
    }
    const active = this._activeId ? this._store.getMetadata(this._activeId) : undefined;
    const activeTurns = this._turnsFor(this._activeId);
    const { selectedModel, mode } = this._conversationModelAndMode(active ? { ...active, turns: activeTurns } : undefined);
    const features = this.featureStore.get();
    this._view?.webview.postMessage({
      type: "initialState",
      mode,
      selectedModel,
      approvalPolicy: this._approvalPolicy(),
      activeId: this._activeId,
      turns: activeTurns,
      previous: this._previousFor(this._activeId),
      usedTokens: active?.usedTokens,
      oauthAccountId: active?.oauthAccountId ?? "",
      oauthAccounts: this._oauthAccountChoices(),
      allowModelOutputEdits: active?.allowModelOutputEdits === true,
      workspaceRoot: active?.workspaceRoot,
      personas: allPersonas(features.customPersonas).map((p) => ({ id: p.id, name: p.name, description: p.description })),
      activePersonaId: active?.personaId ?? features.activePersonaId,
      hasProviders: this._enabledProviders().length > 0 || OAUTH_KINDS.some(kind => oauth.isConnected(kind)),
      teams: this._teamSummaries(features),
      activeTeamIds: features.activeTeamIds ?? [],
      refineModel: features.refineModel ?? "",
      runningConvIds: [...this._sessions.keys()],
      pausedConvIds: [...this._sessions].filter(([, s]) => s.pause).map(([id, s]) => [id, s.pause]),
      workspaceState: this._store.getWorkspaceState(),
      uiPrefs: {
        chatTextSize: features.chatTextSize ?? "default",
        motion: features.motion ?? "full",
        submitWithCtrlEnter: features.submitWithCtrlEnter === true,
        maxTabCount: features.maxTabCount ?? 0,
        completionSound: features.completionSound === true,
        perTabDrafts: features.perTabDrafts !== false,
        historyPanelSide: historyPanelSide(),
      },
    });
    this._sendConversations();
    this._sendWorkflowState();
    this._sendPendingChanges();
    // Re-surface any approvals still waiting (webview may have been reloaded).
    for (const session of this._sessions.values()) {
      for (const { info } of session.pendingApprovals.values()) {
        this._view?.webview.postMessage({ type: "approvalRequest", convId: info.convId, request: info });
      }
    }
  }

  /** Save both representations together so a reload can resume the visible work. */
  private _persistTurnsNow(convId: string, session: RunSession) {
    if (session.persistTimer) { clearTimeout(session.persistTimer); session.persistTimer = undefined; }
    void this._store.update(convId, { turns: session.turns, steps: session.history, contextState: session.contextState }).catch((error) => logError("conversation.persist", error, { conversationId: convId }));
  }

  /** Throttle persistence of live turns (~1/sec) during a run. */
  private _schedulePersistTurns(convId: string, session: RunSession) {
    if (session.persistTimer) return;
    session.persistTimer = setTimeout(() => {
      session.persistTimer = undefined;
      this._persistTurnsNow(convId, session);
    }, 800);
  }

  /** Authoritative turns for a conversation: live session turns if running, else stored. */
  /** Earlier conversations in a continuation chain, oldest first, shown read-only above the current one. */
  private _previousFor(convId?: string): { id: string; title: string; turns: Turn[] }[] {
    const chain: { id: string; title: string; turns: Turn[] }[] = [];
    const seen = new Set(convId ? [convId] : []);
    let from = convId ? this._store.get(convId)?.continuedFrom : undefined;
    while (from && !seen.has(from)) {
      seen.add(from);
      const conv = this._store.get(from);
      if (!conv) break;
      chain.unshift({ id: from, title: conv.title, turns: this._turnsFor(from) });
      from = conv.continuedFrom;
    }
    return chain;
  }

  private _turnsFor(convId?: string): Turn[] {
    if (!convId) return [];
    const live = this._sessions.get(convId);
    if (live) return live.turns;
    return this._store.get(convId)?.turns ?? [];
  }

  /**
   * Drop turns (and the matching model-history steps) at/after `turnIndex` so an
   * edited message can be re-sent as if the later conversation never happened.
   * Turn `turnIndex` (the edited user turn) is removed too — it is re-appended by
   * the caller with the new text/model. Steps align by counting user steps: keep
   * everything before the Nth user step, where N = user turns before `turnIndex`.
   */
  /** Turns and model-history steps that remain when a conversation is cut at `turnIndex`. */
  private _truncated(conv: { turns: Turn[]; steps: Step[] }, turnIndex: number): { turns: Turn[]; steps: Step[] } {
    const turns = conv.turns.slice(0, turnIndex);
    // Count user turns kept — that's how many user steps to keep.
    const keepUserSteps = turns.filter((t) => t.role === "user").length;
    let seen = 0;
    let cut = conv.steps.length;
    for (let i = 0; i < conv.steps.length; i++) {
      const step = conv.steps[i];
      // Steering steps belong to the request they refined (not a user turn).
      if (step.kind === "user" && !step.synthetic && !step.steering) {
        if (seen === keepUserSteps) { cut = i; break; }
        seen++;
      }
    }
    return { turns, steps: conv.steps.slice(0, cut) };
  }

  /**
   * History for a fork that ends with the response at `turnIndex`, or undefined
   * to fork everything. The cut lands on the next user message so the fork keeps
   * the whole response even when it spans several assistant turns.
   */
  private _forkSnapshot(convId: string, turnIndex: unknown): Pick<Conversation, "turns" | "steps" | "contextState" | "usedTokens"> | undefined {
    const conv = this._store.get(convId);
    if (!conv || typeof turnIndex !== "number" || !Number.isInteger(turnIndex) || turnIndex < 0 || turnIndex >= conv.turns.length) return undefined;
    const next = conv.turns.findIndex((turn, index) => index > turnIndex && turn.role === "user");
    if (next === -1) return undefined;
    const { turns, steps } = this._truncated(conv, next);
    // Collaborators, checkpoints and cache timing belong to the original; only still-valid compactions carry over.
    return { turns, steps, contextState: truncateContext(steps, conv.contextState), usedTokens: undefined };
  }

  private async _truncateConversation(convId: string, turnIndex: number) {
    const conv = this._store.get(convId);
    if (!conv) return;
    const { turns, steps } = this._truncated(conv, turnIndex);
    // Keep the newest compaction that predates the cut so the next run resends its summary, not the whole history.
    await this._store.update(convId, { turns, steps, contextState: truncateContext(steps, conv.contextState) });
  }

  /** Pending file changes in a conversation made at or after `turnIndex`. */
  private _changesSince(convId: string, turnIndex: number): number {
    const scope = { conversationId: convId };
    return pendingChanges.list(scope).filter((c) =>
      Math.max(-1, ...pendingChanges.snapshots(c.path, scope).map((s) => s.owner?.turnIndex ?? -1)) >= turnIndex).length;
  }

  /** What resending from a message in an earlier (continued) conversation would cost. */
  private _estimateResend(convId: string, turnIndex: number, text: string): { tokens: number; cacheWarm: boolean; changes: number } | undefined {
    const conv = this._store.get(convId);
    if (!conv) return undefined;
    const steps = this._truncated(conv, turnIndex).steps;
    // What the run will actually send: the newest still-valid compaction plus later messages.
    const kept = stepsTokens(restoreContext(steps, truncateContext(steps, structuredClone(conv.contextState))));
    // The system prompt and tool schemas are not stored; infer them from the last real request.
    const last = conv.contextState?.lastPromptTokens ?? conv.usedTokens ?? 0;
    const overhead = Math.max(0, last - stepsTokens(restoreContext(conv.steps, structuredClone(conv.contextState))));
    const state = conv.contextState;
    const cacheWarm = !!state?.lastPromptAt && !isCacheCold(state.lastPromptAt, state.cacheTtlMs ?? 300_000);
    return { tokens: kept + overhead + Math.ceil(text.length / 4), cacheWarm, changes: this._changesSince(convId, turnIndex) };
  }

  /**
   * Edit, resend or revert a message in an earlier conversation of the visible chain.
   * Like editing any earlier message, everything after it leaves the tab: the newer
   * continuations are archived (recoverable from History) and the tab switches to `convId`.
   */
  private async _editPrevious(data: { fromConvId: string; convId: string; fromIndex: number; text: string; attachments?: Attachment[]; model?: string; account?: string; mode?: string; revertFiles?: boolean; restore?: boolean }) {
    const later: string[] = [];
    for (let id: string | undefined = data.fromConvId; id && id !== data.convId; id = this._store.getMetadata(id)?.continuedFrom) {
      if (later.includes(id)) break;
      later.push(id);
    }
    if (!this._store.has(data.convId) || this._store.getMetadata(later.at(-1) ?? "")?.continuedFrom !== data.convId) {
      throw new Error("That message is not part of this conversation's history.");
    }
    if ([data.convId, ...later].some((id) => this._sessions.has(id))) throw new Error("Stop the active run before editing an earlier message.");
    for (const id of later) {
      this._clearIdleCheckpoint(id);
      await this._store.update(id, { archivedAt: Date.now() });
    }
    if (data.restore) {
      if (data.revertFiles) await pendingChanges.rejectAll({ conversationId: data.convId, fromTurnIndex: data.fromIndex });
      await this._truncateConversation(data.convId, data.fromIndex);
    } else {
      // The account chosen in the edit composer was pinned on the chat being left, so carry it to the resent one.
      const account = this._accountChoice(data.account);
      if (account !== undefined) await this._setConversationAccount(data.convId, account, false);
    }
    this._view?.webview.postMessage({ type: "conversationRedirected", from: data.fromConvId, to: data.convId, fromTurns: this._turnsFor(data.fromConvId) });
    await this._selectConversation(data.convId);
    if (data.restore) {
      this._view?.webview.postMessage({ type: "queueDraft", convId: data.convId, draft: { text: data.text, attachments: data.attachments?.length ? data.attachments : undefined } });
      return;
    }
    await this._handleMessage(data.text, data.attachments, {
      convId: data.convId, fromIndex: data.fromIndex, model: data.model, mode: data.mode, revertFiles: data.revertFiles,
    });
  }

  private _sendConversations() {
    this._view?.webview.postMessage({
      type: "conversations",
      list: this._store.list({ archived: false }),
      activeId: this._activeId,
      runningConvIds: [...this._sessions.keys()],
    });
  }

  private async _newConversation(personaId?: string) {
    this._pendingNewConversation = undefined;
    const features = this.featureStore.get();
    this._pendingPersonaId = personaId ?? features.activePersonaId;
    const settings = this.settingsManager.getSettings();
    const conv = await this._store.create(this._pendingPersonaId);
    await this._store.update(conv.id, { model: settings.model, mode: this._currentMode });
    this._activeId = conv.id;
    await this._store.setActiveId(conv.id);
    this._view?.webview.postMessage({
      type: "loadConversation",
      activeId: conv.id,
      turns: [],
      personaId: this._pendingPersonaId,
      selectedModel: settings.model,
      mode: this._currentMode,
      oauthAccountId: "",
    });
    this._sendConversations();
    this._sendWorkflowState();
    this._sendPendingChanges();
  }

  private async _setPersona(personaId: string) {
    const conv = this._activeId ? this._store.get(this._activeId) : undefined;
    if (conv) {
      // Persona is locked once the chat has started.
      if (conv.steps.length > 0) {
        return;
      }
      await this._store.update(this._activeId!, { personaId });
    } else {
      this._pendingPersonaId = personaId;
    }
  }

  private async _selectConversation(id: string) {
    const conv = this._store.get(id);
    if (!conv) {
      return;
    }
    this._activeId = id;
    await this._store.setActiveId(id);
    const features = this.featureStore.get();
    const turns = this._turnsFor(id);
    const { selectedModel, mode } = this._conversationModelAndMode({ ...conv, turns });
    this._view?.webview.postMessage({
      type: "loadConversation",
      activeId: id,
      turns,
      previous: this._previousFor(id),
      personaId: conv.personaId ?? features.activePersonaId,
      selectedModel,
      mode,
      usedTokens: conv.usedTokens,
      oauthAccountId: conv.oauthAccountId ?? "",
      running: this._sessions.has(id),
      workspaceRoot: conv.workspaceRoot,
      allowModelOutputEdits: conv.allowModelOutputEdits === true,
    });
    this._sendConversations();
    this._sendWorkflowState();
    this._sendPendingChanges();
    const card = this._checkpointPrompts.get(id);
    if (card) this._view?.webview.postMessage({ type: "checkpointPrompt", convId: id, prompt: card.prompt });
  }

  private async _deleteConversation(id: string) {
    this._deleting.add(id);
    this._queuePaused.add(id);
    this._closeCheckpointPrompt(id);
    try {
      const session = this._sessions.get(id);
      this._cancelSession(id);
      if (session) await session.done;
      await this._queueWorkers.get(id);
      await this._store.delete(id);
      await this._deleteRunJournal(id);
      if (this._activeId === id) {
        this._activeId = undefined;
        this._view?.webview.postMessage({ type: "loadConversation", activeId: undefined, turns: [] });
      }
      this._sendConversations();
      this._sendWorkflowState();
      this._sendPendingChanges();
    } finally {
      this._deleting.delete(id);
    }
  }

  /** A deleted conversation's durable run evidence goes with it. */
  private async _deleteRunJournal(id: string) {
    const storage = workspaceStorageDirectory(this.context);
    const journal = this._journals.get(id) ?? (storage ? new RunJournal(path.join(storage, "runs"), id) : undefined);
    this._journals.delete(id);
    await journal?.delete().catch((error) => logError("conversation.delete-journal", error, { conversationId: id }));
  }

  /** Team list for the composer's Project-mode picker (member names resolved). */
  private _teamSummaries(features: ReturnType<FeatureStore["get"]>) {
    return (features.teams ?? []).map((t) => ({
      id: t.id,
      name: t.name,
      description: t.description,
      members: t.subagentIds
        .map((sid) => features.subagents.find((s) => s.id === sid)?.name)
        .filter((n): n is string => !!n),
    }));
  }

  /** Push live persona list + provider availability to the webview. */
  private _sendConfigState() {
    const features = this.featureStore.get();
    const active = this._activeId ? this._store.getMetadata(this._activeId) : undefined;
    this._view?.webview.postMessage({
      type: "configState",
      approvalPolicy: this._approvalPolicy(),
      personas: allPersonas(features.customPersonas).map((p) => ({ id: p.id, name: p.name, description: p.description })),
      activePersonaId: active?.personaId ?? features.activePersonaId,
      hasProviders: this._enabledProviders().length > 0 || OAUTH_KINDS.some(kind => oauth.isConnected(kind)),
      teams: this._teamSummaries(features),
      activeTeamIds: features.activeTeamIds ?? [],
      refineModel: features.refineModel ?? "",
      oauthAccounts: this._oauthAccountChoices(),
      uiPrefs: {
        chatTextSize: features.chatTextSize ?? "default",
        motion: features.motion ?? "full",
        submitWithCtrlEnter: features.submitWithCtrlEnter === true,
        maxTabCount: features.maxTabCount ?? 0,
        completionSound: features.completionSound === true,
        perTabDrafts: features.perTabDrafts !== false,
        historyPanelSide: historyPanelSide(),
      },
    });
  }

  /** Connected OAuth accounts a chat can be pinned to; never includes credentials. */
  private _oauthAccountChoices(): { id: string; kind: string; label: string; disabled?: boolean }[] {
    return oauth.listAccounts().map((a) => ({
      id: a.id, kind: a.kind,
      label: a.email || a.accountId || a.id.slice(a.id.indexOf(":") + 1),
      ...(a.disabled ? { disabled: true } : {}),
    }));
  }

  /** Resolve the system prompt for the active conversation's persona. */
  private _personaPromptFor(convId: string | undefined, features: ReturnType<FeatureStore["get"]>): string {
    const personas = allPersonas(features.customPersonas);
    const conv = convId ? this._store.getMetadata(convId) : undefined;
    const personaId = conv?.personaId ?? features.activePersonaId;
    return getPersona(personas, personaId).prompt;
  }

  private _answerQuestion(callId: string, answers: Record<string, string[]>) {
    for (const [convId, session] of this._sessions) {
      const resolve = session.pendingQuestions.get(callId);
      if (!resolve) continue;
      session.pendingQuestions.delete(callId);
      session.turns = setQuestionAnswers(session.turns, callId, answers);
      this._persistTurnsNow(convId, session);
      this._view?.webview.postMessage({ type: "questionAnswered", convId, callId, answers });
      resolve(answers);
      return;
    }
  }

  /** Await the user's answers to an ask_question wizard (resolved by the webview). */
  private _askUser(session: RunSession, callId: string, signal?: AbortSignal): Promise<Record<string, string[]>> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error("cancelled");
        err.name = "AbortError";
        reject(err);
        return;
      }
      const onAbort = () => {
        if (session.pendingQuestions.has(callId)) {
          session.pendingQuestions.delete(callId);
          const err = new Error("cancelled");
          err.name = "AbortError";
          reject(err);
        }
      };
      session.pendingQuestions.set(callId, (answers) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(answers);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private _waitForQuotaReset(session: RunSession, resumeAt: number, signal?: AbortSignal, callId?: string): Promise<"timer" | "manual" | QuotaWake> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error("cancelled");
        err.name = "AbortError";
        reject(err);
        return;
      }
      const waiters = session.quotaWaiters ?? (session.quotaWaiters = new Set());
      const cleanup = () => {
        clearTimeout(timer);
        waiters.delete(onManual);
        signal?.removeEventListener("abort", onAbort);
      };
      const onManual = (opts?: QuotaResumeOptions) => {
        if (opts?.callId && callId && opts.callId !== callId) return;
        cleanup();
        resolve(opts?.model || opts?.account !== undefined
          ? { action: "manual", ...(opts.model ? { model: opts.model } : {}), ...(opts.account !== undefined ? { account: opts.account } : {}) }
          : "manual");
      };
      const onTimer = () => {
        cleanup();
        resolve("timer");
      };
      const onAbort = () => {
        cleanup();
        const err = new Error("cancelled");
        err.name = "AbortError";
        reject(err);
      };
      const timer = setTimeout(onTimer, Math.max(0, resumeAt - Date.now()));
      waiters.add(onManual);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Pause a run (or one subagent, by callId) until the user resolves its failed context summary. */
  private _waitForCompactionDecision(session: RunSession, signal: AbortSignal, callId?: string): Promise<CompactionDecision> {
    return new Promise((resolve, reject) => {
      const abortError = () => Object.assign(new Error("cancelled"), { name: "AbortError" });
      if (signal.aborted) { reject(abortError()); return; }
      const key = callId ?? "";
      const waiters = session.compactionWaiters ?? (session.compactionWaiters = new Map());
      const onAbort = () => { if (waiters.get(key) === settle) waiters.delete(key); reject(abortError()); };
      const settle = (decision: CompactionDecision) => {
        waiters.delete(key);
        signal.removeEventListener("abort", onAbort);
        resolve(decision);
      };
      waiters.set(key, settle);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private _postPause(convId: string, state: "off" | "pending" | "paused"): void {
    this._view?.webview.postMessage({ type: "runPause", convId, state });
  }

  /** Request a pause or resume. A pause takes effect at the run's next safe boundary. */
  private _setPaused(convId: string | null | undefined, paused: boolean): void {
    const id = convId ?? this._activeId;
    const session = id ? this._sessions.get(id) : undefined;
    if (!id || !session || session.settled || session.abort.signal.aborted) return;
    if (paused) {
      if (session.pause) return;
      session.pause = "pending";
      this._postPause(id, "pending");
      return;
    }
    if (!session.pause) return;
    session.pause = undefined;
    for (const release of [...session.pauseWaiters ?? []]) release();
    this._postPause(id, "off");
  }

  /** Block at a safe boundary while the run is paused; always resolves, on resume or abort. */
  private _waitIfPaused(convId: string, session: RunSession, signal: AbortSignal): Promise<void> {
    if (!session.pause || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const waiters = session.pauseWaiters ?? (session.pauseWaiters = new Set());
      const release = () => {
        waiters.delete(release);
        signal.removeEventListener("abort", release);
        resolve();
      };
      waiters.add(release);
      signal.addEventListener("abort", release, { once: true });
      if (session.pause === "pending") {
        session.pause = "paused";
        this._postPause(convId, "paused");
      }
    });
  }

  private _resolveCompaction(convId: string | null | undefined, callId: string | undefined, decision: CompactionDecision): void {
    const id = convId ?? this._activeId;
    const session = id ? this._sessions.get(id) : undefined;
    session?.compactionWaiters?.get(callId ?? "")?.(decision);
  }

  private _postSubagentCheckpoint(convId: string, prompt: SubagentCheckpointPrompt | null, id?: string): void {
    this._view?.webview.postMessage({ type: "subagentCheckpointPrompt", convId, ...(prompt ? { prompt } : { id }) });
  }

  /**
   * Hold a subagent until the user decides about its missing checkpoint. The
   * chat it belongs to is brought into view so the red box inside its Task
   * card is seen; the run waits, other subagents keep working.
   */
  private _waitForSubagentCheckpointDecision(convId: string, session: RunSession, request: SubagentCheckpointRequest, write: SubagentCheckpointWriter, signal: AbortSignal): Promise<SubagentCheckpointDecision> {
    return new Promise((resolve, reject) => {
      const abortError = () => Object.assign(new Error("cancelled"), { name: "AbortError" });
      if (signal.aborted) { reject(abortError()); return; }
      const prompts = session.subagentCheckpoints ?? (session.subagentCheckpoints = new Map());
      const prompt: SubagentCheckpointPrompt = { id: `sck_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, ...request };
      const close = () => {
        prompts.delete(prompt.id);
        signal.removeEventListener("abort", onAbort);
        this._postSubagentCheckpoint(convId, null, prompt.id);
      };
      const onAbort = () => { close(); reject(abortError()); };
      prompts.set(prompt.id, { prompt, write, resolve: (decision: SubagentCheckpointDecision) => { close(); resolve(decision); } });
      signal.addEventListener("abort", onAbort, { once: true });
      this._postSubagentCheckpoint(convId, prompt);
      void this._focusConversation(convId).catch(error => logError("subagent.checkpoint-focus", error, { conversationId: convId }));
    });
  }

  /** Show the chat view on a conversation that needs the user. */
  private async _focusConversation(convId: string): Promise<void> {
    if (this._disposed) return;
    await vscode.commands.executeCommand("ocursor.chatView.focus");
    if (this._activeId !== convId && this._store.has(convId)) await this._selectConversation(convId);
  }

  private async _resolveSubagentCheckpoint(convId: string | undefined, promptId: unknown, decision: { choice?: unknown; model?: string; account?: string }): Promise<void> {
    const session = convId ? this._sessions.get(convId) : undefined;
    const entry = typeof promptId === "string" ? session?.subagentCheckpoints?.get(promptId) : undefined;
    if (!convId || !entry || entry.prompt.busy) return;
    if (decision.choice === "skip") { entry.resolve({ action: "skip" }); return; }
    if (decision.choice === "cancel") { entry.resolve({ action: "cancel" }); return; }
    if (decision.choice !== "checkpoint") return;
    entry.prompt = { ...entry.prompt, busy: true, error: undefined };
    this._postSubagentCheckpoint(convId, entry.prompt);
    let result: { record?: CheckpointRecord; error?: string };
    try {
      result = await entry.write({ model: decision.model, account: decision.account });
    } catch (error) {
      result = { error: error instanceof Error ? error.message : String(error) };
    }
    // The run stopped meanwhile; its abort already closed the box.
    if (session?.subagentCheckpoints?.get(entry.prompt.id) !== entry) return;
    if (result.record) { entry.resolve({ action: "checkpoint", record: result.record }); return; }
    entry.prompt = { ...entry.prompt, busy: false, error: result.error ?? "The checkpoint could not be written." };
    this._postSubagentCheckpoint(convId, entry.prompt);
  }

  /**
   * Validate an account choice from the webview: "" = Auto, a connected account
   * id = pin, anything else (absent, unknown) = leave the chat's choice alone.
   */
  private _accountChoice(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    if (!value) return "";
    return oauth.listAccounts().some((a) => a.id === value) ? value : undefined;
  }

  /** Persist a chat's account pin; `notify` mirrors a choice made outside the composer onto its chip. */
  private async _setConversationAccount(id: string, account: string, notify: boolean): Promise<void> {
    if (!this._store.has(id)) return;
    await this._store.update(id, { oauthAccountId: account || undefined });
    if (notify && id === this._activeId) this._view?.webview.postMessage({ type: "accountSelected", convId: id, accountId: account });
  }

  private async _resumeQuotaWait(convId?: string | null, opts?: QuotaResumeOptions): Promise<void> {
    const id = convId ?? this._activeId;
    // Wake the waiting run first: it reads the new model/account from the wake itself.
    const session = id ? this._sessions.get(id) : undefined;
    for (const resume of [...session?.quotaWaiters ?? []]) {
      try { resume(opts); } catch { /* ignore */ }
    }
    // A subagent card's choice applies to that child only; the chat keeps its own.
    if (!id || opts?.callId || !this._store.has(id)) return;
    if (opts?.model) {
      await this._store.update(id, { model: opts.model });
      await this.settingsManager.saveSettings({ model: opts.model });
      if (id === this._activeId) {
        this._view?.webview.postMessage({ type: "modelSelected", model: opts.model });
      }
    }
    if (opts?.account !== undefined) await this._setConversationAccount(id, opts.account, true);
  }

  /** Checkpoints live in the workspace so the agent can read earlier ones with its normal tools. */
  private _checkpointDirFor(convId: string): string {
    const meta = this._store.getMetadata(convId);
    const root = meta?.workspaceRoot ?? findWorkspaceRoot() ?? this.context.globalStorageUri.fsPath;
    return checkpointDirectory(path.join(root, ".opencursor", "checkpoints"), meta?.checkpointChain ?? convId);
  }

  /** A cold conversation with a checkpoint newer than its last reply continues elsewhere. */
  private _coldContinuation(convId: string): CheckpointRecord | undefined {
    if (this.featureStore.get().coldStartCheckpoints === false || this._sessions.has(convId)) return undefined;
    const conv = this._store.get(convId);
    const state = conv?.contextState;
    const record = state?.savedCheckpoint ?? state?.idleCheckpoint;
    if (!conv || !record || !state?.lastPromptAt || !state.cacheTtlMs) return undefined;
    if (conv.queue?.some(item => item.status !== "queued")) return undefined;
    // Writing the checkpoint read (and so renewed) the cached prefix; until that
    // renewal lapses a plain resend is still cheaper than a fresh conversation.
    if (record.at < state.lastPromptAt || !isCacheCold(record.at, state.cacheTtlMs)) return undefined;
    return record;
  }

  /**
   * Continue a conversation in a new, linked one that starts from a checkpoint
   * instead of resending the full (no longer cached) history. Paused subagents
   * move with their ids so the new parent can resume them.
   */
  private async _continueConversation(fromId: string, reason: ContinuationReason, record: CheckpointRecord, request?: ContinuationRequest): Promise<string | undefined> {
    const from = this._store.get(fromId);
    const checkpoint = from ? await readCheckpoint(record.path) : undefined;
    if (!from || !checkpoint) return undefined;
    // The conversation being left must not pay for an idle checkpoint nobody will use.
    this._clearIdleCheckpoint(fromId);
    const { agents: carriedAgents, carried } = await carryCollaborators(from.contextState?.agents);
    const servingAccount = request?.servingAccount;
    const servingKind = servingAccount?.slice(0, servingAccount.indexOf(":") + 1);
    // Unpinned subagents on the chat's provider follow it to the new account; pinned ones and other providers stay.
    const agents = servingAccount
      ? carriedAgents.map(agent => !agent.oauthAccountId && (!agent.servingAccount || agent.servingAccount.startsWith(servingKind!)) ? { ...agent, servingAccount } : agent)
      : carriedAgents;
    const created = await this._store.create(from.personaId);
    const id = created.id;
    const model = request?.model ?? from.model;
    const mode = request?.mode ?? from.mode;
    const account = request?.account !== undefined ? request.account || undefined : from.oauthAccountId;
    await this._store.update(id, {
      title: from.title.replace(/ \(continued\)$/, "") + " (continued)",
      model, mode, oauthAccountId: account, workspaceRoot: from.workspaceRoot,
      continuedFrom: fromId, checkpointChain: from.checkpointChain ?? fromId,
      // Only a conversation that starts after waiting out the reset ignores the quota rule.
      quotaGuard: reason === "quota-guard" ? false : undefined,
      contextState: agents.length || servingAccount ? { ...(agents.length ? { agents } : {}), ...(servingAccount ? { servingAccount } : {}) } : undefined,
    });
    // The old conversation no longer owns these agents or its saved checkpoint.
    if (from.contextState) {
      await this._store.update(fromId, { contextState: { ...from.contextState, savedCheckpoint: undefined, idleCheckpoint: undefined, handoff: undefined } });
    }
    const text = buildContinuationMessage({
      reason, checkpoint, checkpointPath: record.path, checkpointDir: path.dirname(record.path), agents: carried, request: request?.text,
    });
    const continuation = { from: fromId, title: from.title, reason };
    // Requests queued behind the paused run belong to the continuation now.
    const moved = (from.queue ?? []).filter(item => item.status === "queued" && item.id !== request?.requestId);
    const leaving = new Set([...moved.map(item => item.id), ...(request?.requestId ? [request.requestId] : [])]);
    if ((from.queue ?? []).some(item => leaving.has(item.id))) await this._store.updateQueue(fromId, queue => queue.filter(item => !leaving.has(item.id)));
    await this._store.enqueue(id, { id: request?.requestId ?? randomUUID(), text, attachments: request?.attachments, model, mode, createdAt: Date.now(), status: "queued", continuation });
    for (const item of moved) await this._store.enqueue(id, item);
    if (this._activeId === fromId) {
      this._view?.webview.postMessage({ type: "conversationRedirected", from: fromId, to: id, fromTurns: this._turnsFor(fromId) });
      await this._selectConversation(id);
    } else {
      this._sendConversations();
    }
    void this._drainQueue(id);
    this._sendWorkflowState();
    return id;
  }

  /** A run that ended with a handoff (quota reset, or a move to another account) continues in a fresh conversation. */
  private async _consumeHandoff(id: string): Promise<string | undefined> {
    const handoff = this._store.get(id)?.contextState?.handoff;
    if (!handoff) return undefined;
    const next = await this._continueConversation(id, handoff.reason, handoff.checkpoint, { model: handoff.model, account: handoff.account, servingAccount: handoff.servingAccount });
    if (!next) {
      const state = this._store.get(id)?.contextState;
      if (state) await this._store.update(id, { contextState: { ...state, handoff: undefined } });
    }
    this._sendWorkflowState();
    return next;
  }

  private _checkpointPrompts = new Map<string, CheckpointCard>();

  private _postCheckpointPrompts(): void {
    for (const [convId, entry] of this._checkpointPrompts) this._view?.webview.postMessage({ type: "checkpointPrompt", convId, prompt: entry.prompt });
    for (const [convId, session] of this._sessions) {
      for (const entry of session.subagentCheckpoints?.values() ?? []) this._postSubagentCheckpoint(convId, entry.prompt);
    }
  }

  private _openCheckpointPrompt(convId: string, entry: CheckpointCard): void {
    this._checkpointPrompts.set(convId, entry);
    this._view?.webview.postMessage({ type: "checkpointPrompt", convId, prompt: entry.prompt });
  }

  private _closeCheckpointPrompt(convId: string): void {
    if (this._checkpointPrompts.delete(convId)) this._view?.webview.postMessage({ type: "checkpointPrompt", convId, prompt: null });
  }

  /**
   * Decide, when a queued request's turn comes, whether it runs here or first
   * needs a checkpoint: the account changed since the last reply, or the
   * prompt cache expired. "handled" means the request was moved, returned to
   * the composer, or is held by a decision card.
   */
  private async _routeQueued(id: string, item: QueuedMessage): Promise<"run" | "handled"> {
    const open = this._checkpointPrompts.get(id);
    // The card already holds this request, and may be writing its checkpoint; asking again would pay for a second one.
    if (open?.prompt.kind === "cold-send" && open.item?.id === item.id) {
      this._queuePaused.add(id);
      return "handled";
    }
    const conv = this._store.get(id);
    const state = conv?.contextState;
    if (!conv || !state?.lastPromptAt || this.featureStore.get().coldStartCheckpoints === false) return "run";
    const lastPromptAt = state.lastPromptAt;
    const model = item.model ?? this._conversationModelAndMode(conv).selectedModel;
    // A local model has no priced cache and cannot write a checkpoint.
    if (this._localModel(model)) return "run";
    const serving = state.servingAccount;
    const pinned = conv.oauthAccountId;
    let target: string | undefined;
    if (serving) {
      const kind = await this._resolveProviderForModel(model, { load: false }).then(prov => prov.oauthKind, () => undefined);
      // A different provider has no cache to carry over; that is not an account switch.
      if (kind && serving.startsWith(`${kind}:`)) target = pinned?.startsWith(`${kind}:`) ? pinned : oauth.previewAccount(kind, serving);
    }
    const switched = !!serving && !!target && serving !== target;
    const cache = state.accountCache ?? {};
    const to = switched ? cache[target!] : undefined;
    const decision = switched
      ? decideAccountSwitch({ from: cache[serving!], to, contextTokens: state.lastPromptTokens ?? 0,
        tokensSince: to ? Math.ceil(stepsTokens((conv.steps ?? []).slice(to.steps)) * (state.promptTokenRatio ?? 1)) : 0 })
      : state.cacheTtlMs && isCacheCold(lastPromptAt, state.cacheTtlMs) ? "cold" : "continue";
    if (decision === "continue") return "run";

    const request = { text: item.text, attachments: item.attachments, model: item.model, mode: item.mode, requestId: item.id,
      ...(switched ? { account: pinned ?? "", servingAccount: target } : {}) };
    const prompt = { tokens: state.lastPromptTokens ?? 0, model, account: pinned ?? "" };
    const stillQueued = () => !!this._store.getMetadata(id)?.queue?.some(entry => entry.id === item.id && entry.status === "queued");

    const stored = state.savedCheckpoint ?? state.idleCheckpoint;
    const fresh = stored && stored.at >= lastPromptAt ? stored : undefined;

    if (decision === "checkpoint") {
      // A checkpoint written since the last reply already covers this history.
      if (fresh && await this._continueConversation(id, "account-switch", fresh, request)) return "handled";
      const record = await this._writeCheckpointNow(id, { reason: "account-switch", account: serving }).catch((error) => {
        logError("checkpoint.account-switch", error, { conversationId: id });
        return undefined;
      });
      if (!stillQueued()) return "handled";
      if (record && await this._continueConversation(id, "account-switch", record, request)) return "handled";
      // The message is not sent at full price behind the user's back: it goes back to the composer.
      this._queuePaused.add(id);
      await this._returnToComposer(id, item);
      this._openCheckpointPrompt(id, { prompt: { kind: "switch-failed", ...prompt }, item });
      this._sendWorkflowState();
      return "handled";
    }

    // The new account never saw the cached prefix, so the checkpoint is used even while its own write is still warm.
    const record = switched ? fresh : this._coldContinuation(id);
    if (record) {
      this._clearIdleCheckpoint(id);
      if (await this._continueConversation(id, record.reason ?? "idle", record, request)) return "handled";
    } else if (fresh) return "run";
    if ((state.lastPromptTokens ?? 0) < IDLE_CHECKPOINT_MIN_TOKENS) return "run";
    this._queuePaused.add(id);
    this._openCheckpointPrompt(id, { prompt: { kind: "cold-send", ...prompt }, item, request });
    return "handled";
  }

  /** Take a request out of the queue and put its text back in the composer, saved first so a reload keeps it. */
  private async _returnToComposer(id: string, item: QueuedMessage): Promise<void> {
    await this._setDraft(id, { text: item.text, attachments: item.attachments ?? [] });
    await this._store.updateQueue(id, queue => queue.filter(entry => entry.id !== item.id));
  }

  private async _setDraft(id: string, draft: { text: string; attachments: Attachment[] }): Promise<void> {
    const key = this.featureStore.get().perTabDrafts !== false ? id : "\u0000shared";
    await this._store.setWorkspaceState({ drafts: { ...this._store.getWorkspaceState().drafts, [key]: draft } });
    this._view?.webview.postMessage({ type: "queueDraft", convId: id, draft });
  }

  /** Hold a run whose account failed and could not checkpoint until the user picks who writes it. */
  private _waitForCheckpointDecision(convId: string, info: { tokens: number; error: string }, signal: AbortSignal): Promise<CheckpointDecision> {
    return new Promise((resolve, reject) => {
      const abortError = () => Object.assign(new Error("cancelled"), { name: "AbortError" });
      if (signal.aborted) { reject(abortError()); return; }
      const conv = this._store.get(convId);
      const onAbort = () => {
        if (this._checkpointPrompts.get(convId) === entry) this._closeCheckpointPrompt(convId);
        reject(abortError());
      };
      const entry = {
        prompt: { kind: "forced-switch" as const, tokens: info.tokens, model: this._conversationModelAndMode(conv).selectedModel, account: conv?.oauthAccountId ?? "", error: info.error },
        resolve: (decision: CheckpointDecision) => {
          signal.removeEventListener("abort", onAbort);
          resolve(decision);
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this._openCheckpointPrompt(convId, entry);
    });
  }

  private async _resolveCheckpointPrompt(convId: string | undefined, decision: { choice?: unknown; model?: string; account?: string }): Promise<void> {
    const id = convId ?? this._activeId;
    const entry = id ? this._checkpointPrompts.get(id) : undefined;
    if (!id || !entry) return;
    const { kind } = entry.prompt;
    const forced = kind === "forced-switch";
    if (decision.choice === "cancel" && forced) {
      // Stopping the run aborts the wait, which closes the card.
      void this._stopRun(id);
      return;
    }
    if (entry.busy) return;
    const release = () => {
      this._closeCheckpointPrompt(id);
      // Only a card that held a request back paused the queue.
      if (kind !== "cold-send" && kind !== "switch-failed") return;
      this._queuePaused.delete(id);
      void this._drainQueue(id);
      this._sendWorkflowState();
    };
    const item = entry.item;
    const held = () => !!item && !!this._store.getMetadata(id)?.queue?.some(queued => queued.id === item.id && queued.status === "queued");
    // The held request was removed or run from the queue row; nothing is left to decide.
    if (kind === "cold-send" && !held()) { release(); return; }

    if (decision.choice === "cancel") {
      if (kind === "cold-send" && item) await this._returnToComposer(id, item);
      release();
      return;
    }
    if (decision.choice === "retry") {
      if (!forced) return;
      this._closeCheckpointPrompt(id);
      entry.resolve?.({ action: "retry" });
      return;
    }
    if (decision.choice === "send") {
      if (!item || (kind !== "cold-send" && kind !== "switch-failed")) return;
      if (kind === "cold-send") {
        await this._store.updateQueue(id, queue => queue.map(queued => queued.id === item.id ? { ...queued, skipCheckpointRoute: true } : queued));
      } else {
        await this._store.enqueue(id, { ...item, status: "queued", startedAt: undefined, error: undefined, skipCheckpointRoute: true });
        await this._setDraft(id, { text: "", attachments: [] });
      }
      release();
      return;
    }
    if (decision.choice !== "checkpoint" || kind === "switch-failed") return;
    if (kind === "manual") {
      const live = this._sessions.get(id);
      if (live) {
        // A stop already under way (e.g. an account switch) is left alone.
        if (!live.stopSignal.requested) {
          live.manualCheckpoint = { model: decision.model, account: decision.account };
          live.stopSignal.requested = "manual";
          live.stopSignal.hostWrites = true;
        }
        release();
        return;
      }
    }

    entry.busy = true;
    let record: CheckpointRecord | undefined;
    try {
      record = await this._writeCheckpointNow(id, forced
        // The writer is not pinned back to the failing account; on Auto it may still be chosen once it recovers.
        ? { reason: "account-switch", model: decision.model ?? entry.prompt.model, account: decision.account, duringRun: true }
        // On a warm cache an unpicked writer stays on the model and account that hold it.
        : kind === "manual" && entry.prompt.warm ? { reason: "manual", model: decision.model, account: decision.account }
        // The model shown on the card is the one that writes, picked or not.
        : { reason: kind === "cold-send" ? "idle" : "manual", model: decision.model ?? entry.prompt.model, account: decision.account });
    } catch (error) {
      logError("checkpoint.decision", error, { conversationId: id });
    }
    if (this._checkpointPrompts.get(id) !== entry) return;
    entry.busy = false;
    let done = !!record;
    if (record && forced) {
      this._closeCheckpointPrompt(id);
      entry.resolve?.({ action: "checkpoint", record });
      return;
    }
    if (record && kind === "cold-send") {
      if (!held()) { release(); return; }
      this._clearIdleCheckpoint(id);
      done = !!await this._continueConversation(id, record.reason ?? "idle", record, entry.request);
    }
    if (done) { release(); return; }
    entry.prompt = { ...entry.prompt, error: "The checkpoint could not be written." };
    this._view?.webview.postMessage({ type: "checkpointPrompt", convId: id, prompt: entry.prompt });
  }

  private _idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private _clearIdleCheckpoint(convId: string): void {
    const timer = this._idleTimers.get(convId);
    if (timer) clearTimeout(timer);
    this._idleTimers.delete(convId);
  }

  /** Precompute a checkpoint shortly before an idle conversation's prompt cache expires. */
  private _scheduleIdleCheckpoint(convId: string): void {
    this._clearIdleCheckpoint(convId);
    if (this._disposed || this.featureStore.get().coldStartCheckpoints === false) return;
    const delay = idleCheckpointDelay(this._store.get(convId)?.contextState);
    if (delay === undefined) return;
    this._idleTimers.set(convId, setTimeout(() => {
      this._idleTimers.delete(convId);
      void this._writeIdleCheckpoint(convId).catch(error => logError("checkpoint.idle", error, { conversationId: convId }));
    }, delay));
  }

  /**
   * Show a checkpoint written outside a run. Only the turns are saved, from the
   * latest stored copy, and never once a run owns the conversation.
   */
  private async _showCheckpointBox(convId: string, event: Extract<SharedAgentEvent, { type: "checkpoint" }>, live?: RunSession): Promise<void> {
    if (live) {
      // The waiting run owns the transcript; its own persistence saves the box.
      if (this._sessions.get(convId) !== live) return;
      live.turns = applyEvent(live.turns, event);
      this._view?.webview.postMessage({ type: "agentEvent", convId, event });
      return;
    }
    if (this._sessions.has(convId) || this._deleting.has(convId)) return;
    const latest = this._store.get(convId);
    if (!latest) return;
    await this._store.update(convId, { turns: applyEvent(latest.turns, event) });
    this._view?.webview.postMessage({ type: "agentEvent", convId, event });
  }

  private async _writeIdleCheckpoint(convId: string): Promise<void> {
    if (this._disposed || this._sessions.has(convId) || this._deleting.has(convId)) return;
    const conv = this._store.get(convId);
    const state = conv?.contextState;
    if (!conv || conv.archivedAt || conv.queue?.length || idleCheckpointDelay(state) === undefined) return;
    // A checkpoint written after the last reply already covers this history.
    if (state?.savedCheckpoint && state.lastPromptAt && state.savedCheckpoint.at >= state.lastPromptAt) return;
    await this._writeCheckpointNow(convId, { reason: "idle" });
  }

  /**
   * Ask which model and account write a manual checkpoint. Confirming writes it
   * now for an idle conversation, or stops a running one at its next boundary
   * and writes it once the run ends.
   */
  public async createCheckpoint(convId?: string | null): Promise<void> {
    await this._workflowReady;
    const id = convId ?? this._activeId;
    if (!id || this._disposed || this._deleting.has(id) || !this._store.has(id)) return;
    // A card already open, a write in progress, or a stop already requested: asking again would pay twice.
    if (this._checkpointPrompts.has(id) || this._checkpointWrites.has(id)) return;
    const live = this._sessions.get(id);
    if (live && (live.stopSignal.requested || live.manualCheckpoint)) return;
    const conv = this._store.get(id);
    const steps = live ? live.history : conv?.steps;
    if (!conv || !steps?.length) return;
    const state = live ? live.contextState : conv.contextState;
    const cold = !live && !!state?.lastPromptAt && !!state.cacheTtlMs && isCacheCold(state.lastPromptAt, state.cacheTtlMs);
    // The cache belongs to the model of the last reply, whatever the composer shows now.
    const lastTurn = [...(live ? live.turns : conv.turns)].reverse().find(turn => turn.role === "user" && !!turn.model);
    const model = (lastTurn?.role === "user" ? lastTurn.model : undefined) ?? this._conversationModelAndMode(conv).selectedModel;
    this._openCheckpointPrompt(id, { prompt: {
      kind: "manual", tokens: state?.lastPromptTokens ?? stepsTokens(steps), model, account: conv.oauthAccountId ?? "",
      ...(cold ? {} : { warm: true as const }), ...(live ? { running: true as const } : {}),
    } });
  }

  private async _writeManualCheckpoint(id: string, writer: { model?: string; account?: string }): Promise<void> {
    try {
      await this._writeCheckpointNow(id, { reason: "manual", ...writer });
    } catch (error) {
      logError("checkpoint.manual", error, { conversationId: id });
      vscode.window.showErrorMessage(`OpenCursor: The checkpoint could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Turn a written checkpoint off (the conversation no longer continues from
   * it) or back on. Only the box and the conversation's saved checkpoint change;
   * the file stays.
   */
  private async _setCheckpointDisabled(convId: string | undefined, checkpointPath: unknown, disabled: boolean): Promise<void> {
    const id = convId ?? this._activeId;
    if (!id || typeof checkpointPath !== "string" || this._deleting.has(id)) return;
    const live = this._sessions.get(id);
    const conv = live ? undefined : this._store.get(id);
    const turns = live ? live.turns : conv?.turns;
    if (!turns) return;
    let block: CheckpointBlock | undefined;
    for (const turn of turns) {
      if (turn.role !== "assistant") continue;
      for (const candidate of turn.blocks) if (candidate.kind === "checkpoint" && candidate.status === "done" && candidate.path === checkpointPath) block = candidate;
    }
    if (!block) return;
    const event = { type: "checkpoint-disabled" as const, path: checkpointPath, disabled };
    const state: ContextState = { ...((live ? live.contextState : conv?.contextState) ?? {}) };
    if (disabled) {
      if (state.savedCheckpoint?.path === checkpointPath) state.savedCheckpoint = undefined;
      if (state.idleCheckpoint?.path === checkpointPath) state.idleCheckpoint = undefined;
    } else if (block.at !== undefined && (!state.savedCheckpoint || state.savedCheckpoint.at < block.at)) {
      state.savedCheckpoint = { path: checkpointPath, at: block.at, reason: block.reason };
    }
    if (live) {
      // The run holds this object; update it in place so its own save keeps the change.
      live.contextState.savedCheckpoint = state.savedCheckpoint;
      live.contextState.idleCheckpoint = state.idleCheckpoint;
      live.turns = applyEvent(live.turns, event);
    } else {
      await this._store.update(id, { turns: applyEvent(turns, event), contextState: state });
    }
    this._view?.webview.postMessage({ type: "agentEvent", convId: id, event });
  }

  private _checkpointWrites = new Map<string, Promise<CheckpointRecord | undefined>>();

  /**
   * Write a checkpoint outside the run loop and show its box. `model` and
   * `account` (`""` = Auto) change only who writes it. `duringRun` writes for
   * a live run that is waiting on the result, from that run's history; the
   * run stores the record itself.
   */
  private _writeCheckpointNow(convId: string, options: { reason: ContinuationReason; model?: string; account?: string; duringRun?: boolean }): Promise<CheckpointRecord | undefined> {
    if (options.duringRun) return this._runCheckpointWriter(convId, options);
    // Repeating the action while a checkpoint is being written must not pay for a second one.
    const pending = this._checkpointWrites.get(convId);
    if (pending) return pending;
    const write = this._runCheckpointWriter(convId, options).finally(() => this._checkpointWrites.delete(convId));
    this._checkpointWrites.set(convId, write);
    return write;
  }

  private async _runCheckpointWriter(convId: string, options: { reason: ContinuationReason; model?: string; account?: string; duringRun?: boolean }): Promise<CheckpointRecord | undefined> {
    const live = options.duringRun ? this._sessions.get(convId) : undefined;
    if (this._disposed || this._deleting.has(convId) || (options.duringRun ? !live : this._sessions.has(convId))) return undefined;
    const conv = this._store.get(convId);
    const steps = live ? live.history : conv?.steps;
    if (!conv || !steps?.length) return undefined;
    const { selectedModel: ownModel, mode } = this._conversationModelAndMode(conv);
    // The cache belongs to the model and account of the last reply, whatever the composer shows now.
    const lastTurn = [...(live ? live.turns : conv.turns)].reverse().find(turn => turn.role === "user" && !!turn.model);
    const selectedModel = options.model ?? (lastTurn?.role === "user" ? lastTurn.model : undefined) ?? ownModel;
    const prov = await this._resolveProviderForModel(selectedModel, { load: false });
    if (this._localModel(selectedModel)) return undefined;
    const features = this.featureStore.get();
    const settings = this.settingsManager.getSettings();
    const modelKind = prov.oauthKind ?? features.providers.find((p) => p.id === prov.providerId)?.kind;
    const base = (live ? live.contextState : conv.contextState) ?? {};
    // A chosen writer is used as picked: it must not be redirected to the account that held the cache.
    const chosenWriter = options.model !== undefined || options.account !== undefined;
    const contextState = { ...base, ...(chosenWriter ? { servingAccount: undefined } : {}) };
    const abort = new AbortController();
    const stop = () => abort.abort();
    if (live?.abort.signal.aborted) stop();
    live?.abort.signal.addEventListener("abort", stop, { once: true });
    // A message sent meanwhile wins; the checkpoint is only an optimization.
    const watcher = live ? undefined : setInterval(() => { if (this._sessions.has(convId) || this._deleting.has(convId)) stop(); }, 1000);
    let boxes: Promise<void> = Promise.resolve();
    try {
      await withWorkspaceRoot(conv.workspaceRoot, () => runAgent({
        workspaceRoot: findWorkspaceRoot(),
        checkpointOnly: true,
        checkpointReason: options.reason,
        checkpointDir: this._checkpointDirFor(convId),
        apiBaseUrl: prov.baseUrl, apiKey: prov.apiKey, apiKeyPool: prov.apiKeyPool, model: prov.model,
        anthropic: prov.anthropic, oauthKind: prov.oauthKind,
        oauthAccountId: options.account !== undefined ? options.account || undefined
          : (!chosenWriter && prov.oauthKind && base.servingAccount?.startsWith(`${prov.oauthKind}:`) ? base.servingAccount : undefined) ?? conv.oauthAccountId,
        mode, prompt: "", history: steps, contextState,
        promptCacheKey: convId,
        maxTokens: settings.maxResponseLength > 0 ? settings.maxResponseLength : undefined,
        contextTokens: this._contextTokensFor(selectedModel, modelKind),
        modelParams: optionsToParams(this.featureStore.optionsFor(prov.model, modelKind)),
        systemPromptOverride: this._personaPromptFor(convId, features),
        extraInstructions: settings.systemPrompt,
        enableFileReading: settings.enableFileReading,
        enableTerminalSuggestions: settings.enableTerminalSuggestions,
        enableWorkspaceContext: settings.enableWorkspaceContext,
        enableWebSearch: features.webSearchEnabled !== false,
        enableWebFetch: features.webFetchEnabled !== false,
        customSubagents: features.subagents,
        teams: features.teams,
        activeTeamIds: features.activeTeamIds,
        subagentModel: features.agentChoosesSubagentModel ? "" : features.subagentModel,
        agentChoosesSubagentModel: features.agentChoosesSubagentModel === true,
        availableModels: this._modelsForProvider(prov.providerId, prov.oauthKind),
        signal: abort.signal,
        emit: (event) => {
          if (event.type === "usage" && features.trackUsage !== false) void recordUsage(event.model ?? prov.model, event.promptTokens, event.completionTokens, event);
          if (event.type === "checkpoint") boxes = boxes.then(() => this._showCheckpointBox(convId, event, live));
        },
      }));
    } finally {
      if (watcher) clearInterval(watcher);
      live?.abort.signal.removeEventListener("abort", stop);
      await boxes;
    }
    const record = contextState.savedCheckpoint !== base.savedCheckpoint ? contextState.savedCheckpoint : undefined;
    // Save only the record, never the whole state: a run may have started meanwhile.
    if (record && !live && !this._sessions.has(convId)) {
      const latest = this._store.get(convId);
      if (latest) await this._store.update(convId, { contextState: { ...(latest.contextState ?? {}), savedCheckpoint: record, idleCheckpoint: undefined } });
    }
    return record;
  }

  private async _resumeCheckpoint(convId?: string | null, opts?: QuotaResumeOptions): Promise<void> {
    await this._workflowReady;
    const id = convId ?? this._activeId;
    if (!id || this._disposed || this._deleting.has(id) || !this._store.has(id)) return;
    if (this._sessions.has(id)) {
      await this._resumeQuotaWait(id, opts);
      return;
    }
    // The resumed run reads the chat's pin when it starts.
    if (!opts?.callId && opts?.account !== undefined) await this._setConversationAccount(id, opts.account, true);
    const conv = this._store.get(id);
    // A subagent's account choice belongs to that child; the chat's own pin stays as it was.
    if (conv && opts?.callId && opts.account !== undefined) {
      const collab = conv.contextState?.agents?.find((a) => a.id === opts.callId);
      if (collab) {
        collab.oauthAccountId = opts.account;
        await this._store.update(id, { contextState: conv.contextState });
      }
    }
    if (conv && opts?.model) {
      if (opts.callId) {
        const collab = conv.contextState?.agents?.find((a) => a.id === opts.callId);
        if (collab) collab.model = opts.model;
        const turns = conv.turns.map((t) => {
          if (t.role !== "assistant") return t;
          return {
            ...t,
            blocks: t.blocks.map((b) =>
              b.kind === "tool" && b.callId === opts.callId
                ? { ...b, input: { ...(b.input || {}), model: stripModelScope(opts.model!) } }
                : b,
            ),
          };
        });
        await this._store.update(id, { turns, contextState: conv.contextState });
      } else {
        await this._store.update(id, { model: opts.model });
        await this.settingsManager.saveSettings({ model: opts.model });
        if (id === this._activeId) {
          this._view?.webview.postMessage({ type: "modelSelected", model: opts.model });
        }
      }
    }
    const meta = this._store.getMetadata(id);
    const queueItem = meta?.queue?.find((q) => q.status === "interrupted" || q.status === "failed");
    if (queueItem) {
      await this._queueAction(id, queueItem.id, "resume429", !opts?.callId ? opts?.model : undefined);
      return;
    }
    const freshConv = this._store.get(id);
    if (!freshConv || freshConv.steps.length === 0) return;
    const lastUserTurn = [...freshConv.turns].reverse().find((t): t is Extract<Turn, { role: "user" }> => t.role === "user" && !t.steering);
    const lastUserStep = [...freshConv.steps].reverse().find((s) => s.kind === "user" && !s.synthetic && !s.steering) as { text?: string; attachments?: Attachment[] } | undefined;
    const prompt = lastUserTurn?.text || lastUserStep?.text || "Continue";
    const attachments = lastUserTurn?.attachments ?? lastUserStep?.attachments;
    const { selectedModel, mode } = this._conversationModelAndMode(freshConv);
    await this._handleMessage(prompt, attachments, {
      convId: id,
      model: (!opts?.callId && opts?.model) || selectedModel,
      mode,
      resumeFromCheckpoint: true,
    });
  }

  /** Ask for approval in the chat UI; resolves when the user decides (or the run aborts). */
  private async _approveTool(convId: string, session: RunSession, toolName: string, input: any, callId?: string): Promise<boolean | { approved: false; blockedSubject: string }> {
    const decision = this._evaluatePolicy(toolName, input);
    if (decision === "allow") return true;
    const policy = this._approvalPolicy();
    const applicable = actionTypesForCall(toolName, input, getWorkspaceRoot());
    const permissive = Object.fromEntries(Object.keys(DEFAULT_APPROVAL).map((key) => [key, { mode: "allow", allowlist: [], denylist: [] }])) as unknown as ApprovalPolicy;
    const type = applicable.find((key) => evaluateApproval({ ...permissive, [key]: policy[key] }, toolName, input, getWorkspaceRoot()) === "ask")
      ?? actionTypeForCall(toolName, input, getWorkspaceRoot())!;
    if (decision === "deny") {
      // Report the chained command that actually tripped the rule, not the first
      // one on the line (`git add -A; git commit` must name `git commit`).
      const blocked = deniedSubject(this._approvalPolicy(), toolName, input, getWorkspaceRoot());
      return type === "shell" ? { approved: false, blockedSubject: blocked || subjectFor(type, toolName, input) || toolName } : false;
    }

    const subject = subjectFor(type, toolName, input);
    const detail =
      type === "outside"
        ? `access outside workspace: ${subject}`
        : toolName === "Shell"
          ? `$ ${subject}`
          : toolName === "Delete"
            ? `delete ${subject}`
            : toolName === "StrReplace" || toolName === "Write" || toolName === "EditNotebook"
              ? `edit ${subject}`
              : toolName === "WebSearch"
                ? `search: ${subject}`
                : toolName === "WebFetch"
                  ? `fetch ${subject}`
                  : toolName;
    const info: PendingApproval = {
      requestId: `apr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      convId,
      callId,
      toolName,
      actionType: type,
      subject,
      detail: type !== "outside" && applicable.includes("outside") ? `${detail} (outside workspace: ${subjectFor("outside", toolName, input)})` : detail,
      suggestion: suggestPattern(type, toolName, subject),
      input,
    };
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const onAbort = () => settle(false);
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        session.abort.signal.removeEventListener("abort", onAbort);
        session.pendingApprovals.delete(info.requestId);
        this._view?.webview.postMessage({ type: "approvalResolved", convId, requestId: info.requestId, approved: ok });
        resolve(ok);
      };
      session.pendingApprovals.set(info.requestId, { info, resolve: settle });
      this._view?.webview.postMessage({ type: "approvalRequest", convId, request: info });
      // Cancelling the run denies anything still pending.
      if (session.abort.signal.aborted) settle(false);
      else session.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * A policy change from the Settings panel (e.g. switching to "Allow") must
   * settle prompts that were already raised, not just future ones.
   */
  private _reevaluatePendingApprovals() {
    for (const session of this._sessions.values()) {
      for (const p of [...session.pendingApprovals.values()]) {
        const decision = this._evaluatePolicy(p.info.toolName, p.info.input, this._store.getMetadata(p.info.convId)?.workspaceRoot);
        if (decision !== "ask") p.resolve(decision === "allow");
      }
    }
  }

  /** The effective approval policy (user settings over safe defaults). */
  private _approvalPolicy(): ApprovalPolicy {
    return { ...DEFAULT_APPROVAL, ...(this.featureStore.get().approvalPolicy ?? {}) };
  }

  /** Change only the action modes; explicit allow/deny patterns remain authoritative. */
  private async _setApprovalPreset(preset: unknown) {
    if (preset !== "ask" && preset !== "review" && preset !== "allow") return;
    const current = this._approvalPolicy();
    const approvalPolicy = Object.fromEntries((Object.keys(DEFAULT_APPROVAL) as ApprovalActionType[]).map((key) => [key, {
      ...current[key], mode: preset,
    }])) as ApprovalPolicy;
    // The normal feature-change notification refreshes the UI and re-evaluates
    // outstanding approval cards using this same policy.
    await this.featureStore.set({ approvalPolicy });
  }

  /** Evaluate the current approval policy for a tool call. */
  private _evaluatePolicy(toolName: string, input: any, root = getWorkspaceRoot()): "allow" | "ask" | "deny" {
    return evaluateApproval(this._approvalPolicy(), toolName, input, root);
  }

  /** Handle the webview's decision on a pending approval (optionally updating global policy). */
  private async _resolveApproval(data: { requestId: string; approve?: boolean; pattern?: string; addPattern?: "allow" | "deny"; setMode?: ApprovalMode }) {
    for (const session of this._sessions.values()) {
      const p = session.pendingApprovals.get(data.requestId);
      if (!p) continue;
      const { info } = p;

      // Persist policy changes first (pattern additions / mode change → Behavior tab).
      const features = this.featureStore.get();
      const policy: ApprovalPolicy = { ...DEFAULT_APPROVAL, ...(features.approvalPolicy ?? {}) };
      const rule = { ...(policy[info.actionType] ?? DEFAULT_APPROVAL[info.actionType]) };
      let changed = false;
      if (data.setMode && rule.mode !== data.setMode) {
        rule.mode = data.setMode;
        changed = true;
      }
      if (data.pattern?.trim()) {
        const key = data.addPattern === "deny" ? "denylist" : "allowlist";
        if (!rule[key].includes(data.pattern.trim())) {
          rule[key] = [...rule[key], data.pattern.trim()];
          changed = true;
        }
      }
      if (changed) {
        await this.featureStore.set({ approvalPolicy: { ...policy, [info.actionType]: rule } });
      }

      if (data.approve !== undefined) {
        p.resolve(!!data.approve);
      } else {
        // Only the policy changed — re-evaluate; keep asking if still "ask".
        const decision = this._evaluatePolicy(info.toolName, info.input, this._store.getMetadata(info.convId)?.workspaceRoot);
        if (decision !== "ask") p.resolve(decision === "allow");
      }
      return;
    }
  }

  /**
   * Resolve the active provider (Providers tab) into the connection details a
   * request needs. Falls back to the legacy General-tab settings when no
   * provider is configured/active.
   */
  /** Kind-scoped modelOptions key ("<kind>:<id>") for a scoped picker id, so the
   *  same model id keeps separate option state per provider (anthropic vs claude-code). */
  private _optionsKeyFor(scopedId: string): string {
    const sep = scopedId.indexOf("::");
    const realId = sep >= 0 ? scopedId.slice(sep + 2) : scopedId;
    const providerId = sep >= 0 ? scopedId.slice(0, sep) : undefined;
    if (!providerId) return realId;
    const kind = providerId.startsWith("__oauth__:")
      ? providerId.slice("__oauth__:".length)
      : this.featureStore.get().providers.find((p) => p.id === providerId)?.kind;
    return kind ? `${kind}:${realId}` : realId;
  }

  /** Current selectable providers; explicit empty/disabled key pools cannot serve chat. */
  private _enabledProviders(): ProviderConfig[] {
    const features = this.featureStore.get();
    return features.providers.filter(provider => {
      if (!providerEnabled(provider)) return false;
      const preset = PROVIDER_PRESETS[provider.kind];
      if (preset?.noAuth && provider.id === `popular:${provider.kind}`
        && provider.baseUrl.replace(/\/+$/, "") === preset.baseUrl.replace(/\/+$/, "")) return true;
      // Absent metadata is the original single-secret/custom anonymous contract.
      if (provider.apiKeys === undefined) return provider.hasKey !== false || !provider.id.startsWith("popular:");
      return provider.apiKeys.some(key => key.enabled !== false && key.hasKey !== false
        && (key.id === provider.id || key.id.startsWith(`${provider.id}:key:`)));
    });
  }

  /** Whether a model id maps to a managed local llama.cpp model. */
  private _localModel(modelId: string) {
    const scope = modelId.includes("::") ? modelId.slice(0, modelId.indexOf("::")) : undefined;
    if (scope && scope !== "llamacpp") return undefined;
    const bare = stripModelScope(modelId);
    return this.featureStore.get().llamacppModels.find((m) => m.id === modelId || m.id === bare);
  }

  /**
   * Resolve the provider that serves a given model id into connection details.
   * For local models, pass `{ load: true }` to spawn the server if not already
   * running; otherwise the URL is returned without starting it.
   */
  private async _resolveProviderForModel(modelId: string, opts?: { load?: boolean }): Promise<{ baseUrl: string; apiKey: string; apiKeyPool?: ApiKeyPool; model: string; anthropic: boolean; providerId?: string; oauthKind?: oauth.OAuthKind }> {
    const settings = this.settingsManager.getSettings();
    const features = this.featureStore.get();
    const enabled = this._enabledProviders();
    // Picker ids are provider-scoped composites ("<providerId>::<modelId>") so the
    // same model from different providers stays distinct. Split → route exactly.
    const sep = modelId.indexOf("::");
    const scopedProvider = sep >= 0 ? modelId.slice(0, sep) : undefined;
    modelId = stripModelScope(modelId);
    // OAuth account model: route by the exact scoped account kind when present,
    // else fall back to the model→kind map (legacy / bare ids).
    const oauthKind = (scopedProvider?.startsWith("__oauth__:")
      ? (scopedProvider.slice("__oauth__:".length) as oauth.OAuthKind)
      : scopedProvider && isOAuthProviderKind(scopedProvider)
        ? (scopedProvider as oauth.OAuthKind)
        : undefined) ?? (!scopedProvider ? this._oauthModelKind.get(modelId) : undefined);
    if (oauthKind) {
      if (!isOAuthProviderKind(oauthKind) || !oauth.isConnected(oauthKind)) throw new Error("Selected account provider is unavailable or disabled. Connect an enabled account.");
      return { baseUrl: "", apiKey: "", model: modelId, anthropic: false, providerId: oauthKind, oauthKind };
    }
    // Local llama.cpp model: served by the extension's own server, no provider
    // entry required. Ensure it's loaded, then point at its local /v1 endpoint.
    const local = features.llamacppModels.find((m) => m.id === modelId);
    if (local && (!scopedProvider || scopedProvider === "llamacpp")) {
      if (opts?.load) await ensureLoaded(local, features.llamacppConfig);
      // llama-server's /v1 serves the loaded model regardless of the id sent,
      // but pass the gguf basename so logs/aliases line up.
      return { baseUrl: serverUrlFor(local, features.llamacppConfig), apiKey: "", model: local.file || modelId, anthropic: false, providerId: "llamacpp" };
    }
    // Locally-pulled Ollama model: served by the daemon's /v1, no provider entry.
    if ((!scopedProvider || scopedProvider === "ollama") && this._ollamaModelIds.has(modelId)) {
      return { baseUrl: ollama.ollamaOpenAIBase(), apiKey: "", model: modelId, anthropic: false, providerId: "ollama" };
    }
    // 0) Provider-scoped composite id → route to that exact provider.
    let prov: ProviderConfig | undefined;
    if (scopedProvider) {
      prov = enabled.find((p) => p.id === scopedProvider);
      if (!prov) throw new Error(`Selected provider "${scopedProvider}" is unavailable or disabled. Select an enabled provider.`);
    }
    // 1) Catalog/custom model → its tagged provider, else first of matching kind.
    const def = this.featureStore.allModels().find((m) => m.id === modelId);
    if (!prov && def) {
      if (def.providerId) {
        prov = enabled.find((p) => p.id === def.providerId);
        if (!prov) throw new Error(`Selected provider "${def.providerId}" is unavailable or disabled. Select an enabled provider.`);
      }
      // Catalog models only route to popular (built-in) providers by kind.
      if (!prov) prov = enabled.find((p) => p.id.startsWith("popular:") && kindMatches(def.kind, p.kind));
    }
    // 1b) A fetched ID also works on the exact provider that advertised it.
    if (!prov) {
      const pid = this._modelProvider.get(modelId);
      if (pid) prov = enabled.find((p) => p.id === pid);
    }
    if (!prov && def) {
      throw new Error(`No enabled provider serves "${modelId}". Connect its provider or select a model advertised by your configured endpoint.`);
    }
    // 2) Otherwise first enabled provider.
    if (!prov) prov = enabled[0];
    if (prov) {
      const apiKey = prov.apiKeys === undefined ? (await this.settingsManager.getProviderKey(prov.id)) || "" : "";
      return { baseUrl: prov.baseUrl, apiKey, apiKeyPool: providerApiKeyPool(prov, this.featureStore, this.settingsManager), model: modelId, anthropic: prov.kind === "anthropic", providerId: prov.id };
    }
    // No provider configured at all — surface a clear error downstream.
    return { baseUrl: "", apiKey: "", model: modelId, anthropic: false };
  }

  /** Context window for a model: llama.cpp ctx length, else the model's
   *  max_context option ("200k"/"1m"…), else a safe 200k default. */
  private _contextTokensFor(modelId: string, oauthKind?: string): number {
    const f = this.featureStore.get();
    const bare = stripModelScope(modelId);
    const m = this._localModel(modelId);
    if (m) return effectiveContextLength(m, f.llamacppContextLength);
    const opt = this.featureStore.optionsFor(bare, oauthKind).find((o) => o.key === "max_context")?.value;
    return parseContextLabel(opt) || 128_000;
  }

  /** Build the picker model list from ALL enabled providers. */
  private _buildModelList(fetched: { providerId: string; ids: string[] }[]): ModelDef[] {
    const features = this.featureStore.get();
    const enabled = this._enabledProviders();
    // Saved choices include explicitly enabled models. Newly shipped catalog
    // defaults also appear; any explicit disabledModels entry takes precedence.
    // Empty set = legacy/fresh config → fall back to "all catalog enabled".
    const enabledSet = new Set(features.enabledModels.length ? features.enabledModels : this.featureStore.allModels().filter((m) => m.enabled !== false).map((m) => m.id));
    // Only catalog models enabled by default count as auto-on for fetched/OAuth ids.
    const catalogIds = new Set(MODEL_CATALOG.filter((m) => m.enabled !== false).map((m) => m.id));
    // Explicit user opt-outs always win (Models page toggle-off of a catalog default).
    const disabledSet = new Set(features.disabledModels ?? []);
    // Local models (llama.cpp / Ollama) are shown unless explicitly disabled.
    const disabledLocal = new Set(features.disabledLocalModels ?? []);
    const out: ModelDef[] = [];
    const seen = new Set<string>();
    // Catalog/default models served by an enabled provider of matching kind.
    for (const m of this.featureStore.allModels()) {
      // Catalog models default-on; only filter when explicitly disabled.
      if (disabledSet.has(m.id) || (!enabledSet.has(m.id) && !catalogIds.has(m.id))) continue;
      // Custom models tagged to a specific provider route there; else by kind.
      // Catalog models only match popular (built-in) providers — a custom
      // "OpenAI-compatible" endpoint serves its own fetched models, not the catalog.
      const prov = m.providerId ? enabled.find((p) => p.id === m.providerId)
        : enabled.find((p) => p.id.startsWith("popular:") && kindMatches(m.kind, p.kind));
      if (!prov) continue;
      out.push({ ...m, id: `${prov.id}::${m.id}`, modelId: m.id, options: this.featureStore.optionsFor(m.id, prov.kind), group: "default", providerId: prov.id, providerName: prov.name });
      seen.add(`${prov.id}::${m.id}`);
    }
    // Most OAuth catalogs supplement discovery. Antigravity's advertised IDs
    // are authoritative because model availability varies by account project.
    for (const { providerId, ids } of fetched) {
      if (!providerId.startsWith("__oauth__:")) continue;
      const kind = providerId.slice("__oauth__:".length) as oauth.OAuthKind;
      if (!isOAuthProviderKind(kind) || !oauth.isConnected(kind)) continue;
      const label = oauth.OAUTH_LABEL[kind];
      const base = kind;
      const available = kind === "antigravity" ? new Set(ids) : undefined;
      for (const m of this.featureStore.allModels()) {
        if (m.providerId ? m.providerId !== `oauth:${kind}` : !kindMatches(m.kind, kind)) continue;
        if (kind === "antigravity" && !m.providerId && !/^gemini-/i.test(m.id)) continue;
        if (available && !available.has(m.id)) continue;
        const pid = `${providerId}::${m.id}`;
        if (seen.has(pid) || disabledSet.has(m.id) || (!enabledSet.has(m.id) && !catalogIds.has(m.id))) continue;
        out.push({ ...m, id: pid, modelId: m.id, options: this.featureStore.optionsFor(m.id, kind), group: "other", providerId, providerName: label, kind: base as ModelDef["kind"] });
        seen.add(pid);
      }
    }
    // Fetched curated models per provider. Ollama models are surfaced as local
    // models in their own group (shown unless disabled), not the allowlist.
    for (const { providerId, ids } of fetched) {
      // OAuth account models (Claude Code / Codex): own group, toggle via disabledLocal.
      if (providerId.startsWith("__oauth__:")) {
        const kind = providerId.slice("__oauth__:".length) as oauth.OAuthKind;
        if (!isOAuthProviderKind(kind) || !oauth.isConnected(kind)) continue;
        const label = oauth.OAUTH_LABEL[kind];
        const base = kind;
        for (const id of ids) {
          if (kind === "antigravity" && !/^gemini-/i.test(id)) continue;
          const pid = `${providerId}::${id}`;
          if (seen.has(pid)) continue;
          // Account models are disabled by default unless explicitly enabled,
          // except for curated catalog entries that are default-on.
          if (disabledSet.has(id) || (!enabledSet.has(id) && !catalogIds.has(id))) continue;
          // Kind-scoped lookup: prefer a def declared for this OAuth kind, then
          // the base API kind — so the same id can have per-provider names/options.
          out.push({ id: pid, modelId: id, name: this.featureStore.nameFor(id, kind), kind: base as ModelDef["kind"], options: this.featureStore.optionsFor(id, kind), group: "other", providerId, providerName: label });
          seen.add(pid);
        }
        continue;
      }
      // Synthetic Ollama entry (or an explicit ollama-kind provider): local group.
      const ollamaProv = enabled.find((p) => p.kind === "ollama");
      const isOllama = providerId === "__ollama__" || ollamaProv?.id === providerId;
      if (isOllama) {
        for (const id of ids) {
          const pid = `ollama::${id}`;
          if (seen.has(pid) || disabledLocal.has(id)) continue;
          out.push({ id: pid, modelId: id, name: id, kind: "ollama", options: this.featureStore.optionsFor(id, "ollama"), group: "default", providerId: "ollama", providerName: "Local (Ollama)" });
          seen.add(pid);
        }
        continue;
      }
      const prov = enabled.find((p) => p.id === providerId);
      if (!prov) continue;
      for (const id of ids) {
        const pid = `${prov.id}::${id}`;
        if (seen.has(pid)) continue;
        // Fetched provider models are disabled by default unless explicitly enabled
        // (or already in the curated catalog).
        if (disabledSet.has(id) || (!enabledSet.has(id) && !catalogIds.has(id))) continue;
        out.push({ id: pid, modelId: id, name: this.featureStore.nameFor(id), kind: prov.kind, options: this.featureStore.optionsFor(id, prov.kind), group: "other", providerId: prov.id, providerName: prov.name });
        seen.add(pid);
      }
    }
    // Local llama.cpp models are selectable unless disabled — no provider entry
    // needed. Selecting one auto-loads its server and routes to local /v1.
    for (const m of features.llamacppModels) {
      const pid = `llamacpp::${m.id}`;
      if (seen.has(pid)) continue;
      if (disabledLocal.has(m.id)) continue;
      // Expose the effective ctx so the composer ring's total matches what the trimmer uses.
      const ctx = effectiveContextLength(m, features.llamacppContextLength);
      const ctxLabel = ctx >= 1_000_000 ? `${ctx / 1_000_000}m` : `${Math.round(ctx / 1000)}k`;
      out.push({ id: pid, modelId: m.id, name: m.name, kind: "llamacpp", options: [{ key: "max_context", label: "Context", type: "select", values: [ctxLabel], value: ctxLabel }], group: "default", providerId: "llamacpp", providerName: "Local (llama.cpp)" });
      seen.add(pid);
    }
    return out;
  }

  /**
   * Bare model ids the given provider/OAuth account can actually serve. Used to
   * reject subagent model slugs the agent invented or borrowed from another provider.
   */
  private _modelsForProvider(providerId?: string, oauthKind?: oauth.OAuthKind): string[] {
    const list = this._buildModelList(this._fetchedCache ?? []);
    const wanted = oauthKind ? `__oauth__:${oauthKind}` : providerId;
    const sameProviderBare = wanted
      ? list.filter((m) => m.providerId === wanted).map((m) => m.modelId || stripModelScope(m.id))
      : [];
    const allScoped = list.map((m) => m.id);
    return [...new Set([...sameProviderBare, ...allScoped])];
  }

  private _refineAbort?: AbortController;

  /**
   * Rewrite the composer draft with the refine model (or the chat's model).
   * Mention pills are swapped for placeholders so the model can't break them.
   * The reply goes back to the webview, which replaces the draft undoably.
   */
  private async _refinePrompt(requestId: string, text: string, fallbackModel: string): Promise<void> {
    const reply = (result: { text?: string; error?: string }) =>
      this._view?.webview.postMessage({ type: "promptRefined", requestId, ...result });
    this._refineAbort?.abort();
    const abort = new AbortController();
    this._refineAbort = abort;
    try {
      if (!text.trim()) throw new Error("Type a prompt to refine first.");
      const model = this.featureStore.get().refineModel || fallbackModel || this.settingsManager.getSettings().model;
      if (!model || model === "auto") throw new Error("Choose a model for Refine first.");
      const prov = await this._resolveProviderForModel(model);
      if (!prov.oauthKind && !prov.baseUrl) throw new Error(`The refine model "${model}" has no reachable provider.`);
      const { text: protectedText, tags } = protectMentions(text);
      const out = await completeText({
        apiBaseUrl: prov.baseUrl, apiKey: prov.apiKey, apiKeyPool: prov.apiKeyPool, anthropic: prov.anthropic, oauthKind: prov.oauthKind,
        model: prov.model, system: REFINE_SYSTEM_PROMPT, user: protectedText, signal: abort.signal, timeoutMs: 90_000, maxTokens: 8_000,
        onUsage: (event) => {
          if (this.featureStore.get().trackUsage !== false) void recordUsage(event.model ?? prov.model, event.promptTokens ?? 0, event.completionTokens ?? 0, event);
        },
      });
      const refined = cleanRefinedText(out);
      if (!refined) throw new Error("The model returned an empty prompt.");
      reply({ text: restoreMentions(refined, tags) });
    } catch (e: any) {
      reply({ error: abort.signal.aborted ? "cancelled" : e?.message || String(e) });
    } finally {
      if (this._refineAbort === abort) this._refineAbort = undefined;
    }
  }

  /**
   * Ask the planner model to assign the selected models to every subagent and
   * propose squads. Returns a validated composition; the caller applies it.
   */
  public async composeTeam(planner: string, selected: string[], signal?: AbortSignal): Promise<Composition> {
    const available = this._buildModelList(this._fetchedCache ?? []).filter((m) => m.id !== "auto");
    const { matched, missing } = matchSelectedModels(available, selected);
    const pool = selected.length ? matched : available;
    if (!pool.length) {
      throw new Error(`None of the selected models are available to the agent (${missing.join(", ")}). Enable them under Models, or refresh the model list.`);
    }
    if (!planner) throw new Error("Choose a planner model first.");
    const prov = await this._resolveProviderForModel(planner);
    if (!prov.oauthKind && !prov.baseUrl) throw new Error(`The planner model "${planner}" has no reachable provider.`);
    const features = this.featureStore.get();
    const { system, user } = buildComposerPrompt(features, pool.map((m) => ({ id: m.id, name: m.name, providerName: m.providerName })));
    const text = await completeText({
      apiBaseUrl: prov.baseUrl, apiKey: prov.apiKey, apiKeyPool: prov.apiKeyPool, anthropic: prov.anthropic, oauthKind: prov.oauthKind,
      model: prov.model, system, user, signal,
      onUsage: (event) => {
        if (this.featureStore.get().trackUsage !== false) void recordUsage(event.model ?? prov.model, event.promptTokens ?? 0, event.completionTokens ?? 0, event);
      },
    });
    return parseComposition(text, features.subagents, pool.map((m) => m.id));
  }

  /**
   * Send one tiny request to a model. A provider's quota window usually starts
   * on the first request, so this lets the user start (and see) the reset timer.
   */
  public async pingModel(model: string, signal?: AbortSignal, target?: string): Promise<string> {
    if (!model) throw new Error("Choose a model to ping first.");
    const onUsage = (fallbackModel: string) => (event: { model?: string; promptTokens?: number; completionTokens?: number }) => {
      if (this.featureStore.get().trackUsage !== false) void recordUsage(event.model ?? fallbackModel, event.promptTokens ?? 0, event.completionTokens ?? 0, event as any);
    };
    // Reasoning models spend part of the budget before answering; keep a little headroom.
    const request = { system: "Reply with one short word.", user: "Hi", signal, timeoutMs: 60_000, maxTokens: 64, maxRetries: 0 };
    const bare = stripModelScope(model);

    // A specific account or provider was picked. It may be disabled: a ping is a
    // deliberate one-off, so it bypasses the enablement that gates normal chat.
    if (target?.startsWith("account:")) {
      const id = target.slice("account:".length);
      if (!oauth.listAccounts().some((a) => a.id === id)) throw new Error("That account is no longer connected.");
      const deadline = AbortSignal.timeout(request.timeoutMs);
      const sig = signal ? AbortSignal.any([signal, deadline]) : deadline;
      let text = "";
      const record = onUsage(bare);
      for await (const ev of oauth.streamOAuthAccountChat(id, {
        model: bare, messages: [{ role: "system", content: request.system }, { role: "user", content: request.user }], maxTokens: request.maxTokens, signal: sig,
      })) {
        if (ev.type === "text-delta") text += ev.text;
        if (ev.type === "usage") record(ev);
      }
      return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
    }
    if (target?.startsWith("provider:")) {
      const id = target.slice("provider:".length);
      const provider = this.featureStore.get().providers.find((p) => p.id === id);
      if (!provider) throw new Error("That provider is no longer configured.");
      const apiKey = await this._anyProviderKey(provider);
      if (PROVIDER_PRESETS[provider.kind]?.needsKey && !apiKey) throw new Error(`${provider.name || provider.id} has no stored API key.`);
      return completeText({
        apiBaseUrl: provider.baseUrl, apiKey, anthropic: provider.kind === "anthropic", model: bare, ...request, onUsage: onUsage(bare),
      });
    }

    const prov = await this._resolveProviderForModel(target === "llamacpp" || target === "ollama" ? `${target}::${bare}` : model, { load: true });
    if (!prov.oauthKind && !prov.baseUrl) throw new Error(`The model "${model}" has no reachable provider.`);
    return completeText({
      apiBaseUrl: prov.baseUrl, apiKey: prov.apiKey, apiKeyPool: prov.apiKeyPool, anthropic: prov.anthropic, oauthKind: prov.oauthKind,
      model: prov.model, ...request, onUsage: onUsage(prov.model),
    });
  }

  /** First stored key for a provider, preferring enabled keys; ignores the provider's own enabled flag. */
  private async _anyProviderKey(provider: ProviderConfig): Promise<string> {
    if (provider.apiKeys === undefined) return (await this.settingsManager.getProviderKey(provider.id)) || "";
    const keys = provider.apiKeys.filter((k) => k.id === provider.id || k.id.startsWith(`${provider.id}:key:`));
    for (const key of [...keys.filter((k) => k.enabled !== false), ...keys.filter((k) => k.enabled === false)]) {
      const secret = (await this.settingsManager.getProviderKey(key.id))?.trim();
      if (secret) return secret;
    }
    return "";
  }

  /** Auto mode: ask the judge model to choose an enabled model for the task. */
  private async _resolveAutoModel(task: string): Promise<string> {
    const features = this.featureStore.get();
    const candidates = this._buildModelList(this._fetchedCache ?? []).map((m) => m.id).filter((id) => id !== "auto");
    if (candidates.length === 0) return this.settingsManager.getSettings().model || "";
    if (candidates.length === 1) return candidates[0];
    const judge = features.autoJudgeModel || candidates[0];
    try {
      const jprov = await this._resolveProviderForModel(judge);
      // Local judge whose server isn't running would need a full model load just
      // to route — not worth it; fall back to the first candidate instead.
      const judgeIsLocal = !!this._localModel(judge);
      if (judgeIsLocal && !isRunning(stripModelScope(judge))) return candidates[0];
      if (!jprov.oauthKind && !jprov.baseUrl) return candidates[0]; // unroutable judge
      const picked = await pickModel(jprov.baseUrl, jprov.apiKey, jprov.model, candidates, task, jprov.anthropic, jprov.oauthKind, {
        apiKeyPool: jprov.apiKeyPool,
        onUsage: (event) => {
          if (this.featureStore.get().trackUsage !== false) void recordUsage(event.model ?? jprov.model, event.promptTokens ?? 0, event.completionTokens ?? 0, event);
        },
      });
      if (picked && candidates.includes(picked)) return picked;
      // Judge may reply with a bare model id (no provider scope) — match it.
      const scoped = candidates.find((c) => stripModelScope(c) === stripModelScope(picked));
      if (scoped) return scoped;
    } catch {
      // fall through to default
    }
    return candidates[0];
  }

  /**
   * Publish a fetched id map to the webview + routing tables.
   * Rebuilds ModelDef options from featureStore (cheap, no network).
   */
  /** Provider endpoints/enablement plus the key/account epoch: what a network model fetch depends on. */
  private _modelSourcesKey(): string {
    return JSON.stringify([this.featureStore.get().providers, this.featureStore.sourceEpoch ?? 0]);
  }

  private _publishFetched(fetched: { providerId: string; ids: string[] }[]) {
    this._ollamaModelIds = new Set(fetched.find((f) => f.providerId === "__ollama__")?.ids ?? []);
    this._oauthModelKind = new Map();
    for (const { providerId, ids } of fetched) {
      if (!providerId.startsWith("__oauth__:")) continue;
      const kind = providerId.slice("__oauth__:".length) as oauth.OAuthKind;
      if (!isOAuthProviderKind(kind) || !oauth.isConnected(kind)) continue;
      for (const id of ids) if (!this._oauthModelKind.has(id)) this._oauthModelKind.set(id, kind);
    }
    this._modelProvider = new Map();
    for (const { providerId, ids } of fetched) {
      if (providerId === "__ollama__" || providerId.startsWith("__oauth__:")) continue;
      for (const id of ids) if (!this._modelProvider.has(id)) this._modelProvider.set(id, providerId);
    }
    const allIds = fetched.flatMap((f) => f.ids);
    const modelList = this._buildModelList(fetched);
    const settings = this.settingsManager.getSettings();
    if (settings.model === "auto" || (settings.model && !modelList.some((m) => m.id === settings.model))) {
      settings.model = modelList[0]?.id || "";
      void this.settingsManager.saveSettings(settings).then(() => {
        this._view?.webview.postMessage({ type: "modelSelected", model: settings.model });
      });
    }
    this._view?.webview.postMessage({ type: "modelsFetched", models: allIds, modelList: withThinkingLevels(modelList) });
  }

  /**
   * Paint cache immediately (no wait), then always list models from providers.
   * Cache is startup UX only — never skips a network refresh.
   */
  private async _handleFetchModels() {
    // Instant paint from last session / memory (or catalog-only if cold).
    this._publishFetched(this._fetchedCache || []);

    // Coalesce concurrent callers onto one in-flight list (still always runs).
    if (this._fetchInflight) { this._fetchNeedsRefresh = true; return this._fetchInflight; }

    this._fetchInflight = (async () => {
      do {
        this._fetchNeedsRefresh = false;
        await this._networkFetchModels();
      } while (this._fetchNeedsRefresh);
    })().finally(() => {
      this._fetchInflight = null;
    });
    return this._fetchInflight;
  }

  private async _networkFetchModels() {
    const enabled = this._enabledProviders();
    const [providerFetched, ollamaIds, ...oauthBatches] = await Promise.all([
      Promise.all(
        enabled.map(async (p) => {
          const anthropic = p.kind === "anthropic";
          try {
            const models = await listModels(p.baseUrl, "", anthropic, { apiKeyPool: providerApiKeyPool(p, this.featureStore, this.settingsManager) });
            return { providerId: p.id, ids: models.map((m) => m.id) };
          } catch {
            return { providerId: p.id, ids: [] as string[] };
          }
        }),
      ),
      ollama.listModels().then((ms) => ms.map((m) => m.name)).catch(() => [] as string[]),
      ...OAUTH_KINDS.map(async (kind) => {
        if (!oauth.isConnected(kind)) return { kind, ids: [] as string[] };
        try {
          return { kind, ids: await oauth.listOAuthModels(kind) };
        } catch {
          return { kind, ids: [] as string[] };
        }
      }),
    ]);

    const fetched = [...providerFetched];
    if (ollamaIds.length) fetched.push({ providerId: "__ollama__", ids: ollamaIds });
    for (const { kind, ids } of oauthBatches) {
      if (ids.length) fetched.push({ providerId: `__oauth__:${kind}`, ids });
    }

    this._fetchedCache = fetched;
    void this.context.globalState.update(SidebarProvider.MODELS_CACHE_KEY, { fetched });
    this._publishFetched(fetched);
  }

  private async _browseAttachments() {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: "Attach",
      filters: { Attachments: ["png", "jpg", "jpeg", "gif", "webp", "txt", "md", "json", "ts", "tsx", "js", "jsx", "py", "css", "html"] },
    });
    if (!uris || uris.length === 0) {
      return;
    }
    const attachments: Attachment[] = [];
    for (const uri of uris) {
      try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        const name = uri.path.split("/").pop() || "file";
        const ext = name.split(".").pop()?.toLowerCase() || "";
        const imageExt: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
        if (imageExt[ext]) {
          const b64 = Buffer.from(bytes).toString("base64");
          attachments.push({ id: `a_${Date.now()}_${attachments.length}`, name, mime: imageExt[ext], data: `data:${imageExt[ext]};base64,${b64}`, kind: "image" });
        } else {
          const text = Buffer.from(bytes).toString("utf8");
          attachments.push({ id: `a_${Date.now()}_${attachments.length}`, name, mime: "text/plain", data: text, kind: "text" });
        }
      } catch {
        // skip unreadable file
      }
    }
    if (attachments.length) {
      this._view?.webview.postMessage({ type: "attachmentsPicked", attachments });
    }
  }

  private _handleMessage(
    text: string,
    attachments?: Attachment[],
    edit?: { convId?: string | null; fromIndex?: number; model?: string; mode?: string; revertFiles?: boolean; runId?: string; resumeFromCheckpoint?: boolean; continuation?: ContinuationInfo },
  ) {
    const id = edit?.convId === undefined ? this._activeId : edit.convId;
    return withWorkspaceRoot(id ? this._store.getMetadata(id)?.workspaceRoot : undefined, () => this._handleMessageInWorkspace(text, attachments, edit));
  }

  private async _handleMessageInWorkspace(
    text: string,
    attachments?: Attachment[],
    edit?: { convId?: string | null; fromIndex?: number; model?: string; mode?: string; revertFiles?: boolean; runId?: string; resumeFromCheckpoint?: boolean; continuation?: ContinuationInfo },
  ) {
    if (!text.trim() && (!attachments || attachments.length === 0)) {
      vscode.window.showWarningMessage("OpenCursor: Message cannot be empty");
      return;
    }

    // Capture routing before any asynchronous work; switching tabs cannot retarget a send.
    let convId = edit?.convId !== undefined ? edit.convId ?? undefined : this._activeId;
    const selectedAtSubmit = this._activeId;
    const convMetaAtSubmit = convId ? this._store.getMetadata(convId) : undefined;
    const submittedMode = (edit?.mode ?? convMetaAtSubmit?.mode ?? this._currentMode) as Mode;
    const submittedModel = edit?.model ?? convMetaAtSubmit?.model ?? this.settingsManager.getSettings().model;
    const queueRunStopped = () => !!edit?.runId && !!convId && (this._disposed || this._queuePaused.has(convId)
      || !this._store.getMetadata(convId)?.queue?.some(item => item.id === edit.runId && item.status === "running"));
    if (convId && (this._deleting.has(convId) || !this._store.has(convId))) return;
    if (queueRunStopped()) return "cancelled";
    const existing = convId ? this._sessions.get(convId) : undefined;
    if (existing) {
      if (!existing.settled) this._cancelSession(convId!);
      await existing.done;
      if (this._deleting.has(convId!)) return;
    }

    // Mentions live IN the text as self-contained tokens "@[kind:name](path)",
    // so they survive edits/reloads. Parse them out and resolve into context
    // blocks appended to the prompt. Best-effort; failures are skipped.
    const docSources = this.featureStore.get().docSources ?? [];
    const mentions = parseMentionTokens(text) as HostMentionItem[];
    let mentionContext = "";
    if (mentions.length) {
      mentionContext = await resolveMentions(mentions, text, docSources, {
        summarize: (convId) => {
          const conv = this._store.get(convId);
          if (!conv) return undefined;
          return turnsToTranscript(conv.turns, 6000);
        },
      }).catch(() => "");
    }

    // Editing an earlier message: truncate persisted turns + model history to
    // that point, and optionally revert still-pending file edits made after it.
    if (edit?.fromIndex != null && convId && this._store.has(convId)) {
      if (edit.revertFiles) await pendingChanges.rejectAll({ conversationId: convId, fromTurnIndex: edit.fromIndex });
      await this._truncateConversation(convId, edit.fromIndex);
    }
    const settings = this.settingsManager.getSettings();
    let modelId = submittedModel;
    // Auto mode is hidden for now; a lingering "auto" selection (or empty)
    // resolves to the first enabled model. (Judge-based routing kept in
    // _resolveAutoModel for when Auto returns.)
    if (modelId === "auto" || !modelId) {
      modelId = this._buildModelList([]).find((m) => m.id !== "auto")?.id || modelId;
    }
    // Resolve connection details without starting a local server yet — we want
    // the chat UI to show a "loading model" state while it boots (below).
    const prov = await this._resolveProviderForModel(modelId, { load: false });
    if (queueRunStopped()) return "cancelled";
    const apiKey = prov.apiKey;

    if (!apiKey && !prov.apiKeyPool && prov.anthropic) {
      vscode.window.showErrorMessage("OpenCursor: Missing API key. Please open settings to add one.");
      this._view?.webview.postMessage({
        type: "error",
        convId,
        message: "Missing API Key. Provide it in Settings.",
      });
      return;
    }

    // A new chat gets its record once; existing/background sends retain their target.
    const created = !convId;
    if (!convId) {
      const features = this.featureStore.get();
      const personaId = this._pendingPersonaId ?? features.activePersonaId;
      const conv = await this._store.create(personaId);
      convId = conv.id;
      if (this._activeId === selectedAtSubmit) this._activeId = conv.id;
      this._pendingPersonaId = undefined;
    }
    const storedConversation = this._store.get(convId);
    // A continuation already carries its predecessor's title.
    const isFirstMessage = (storedConversation?.steps.length ?? 0) === 0 && !edit?.continuation;
    if (isFirstMessage) {
      const fallback = text.trim() ? titleFromText(renderMentionTokens(text)) : attachments?.length ? `${attachments.length} attachment(s)` : "New chat";
      await this._store.update(convId, { title: fallback });
    }
    if (queueRunStopped()) return "cancelled";
    const history = storedConversation?.steps ?? [];
    const contextState = storedConversation?.contextState ?? {};
    const resumeFromCheckpoint = Boolean(edit?.resumeFromCheckpoint && history.length > 0);
    if (resumeFromCheckpoint && prov.oauthKind) {
      oauth.clearOAuthCooldowns(prov.oauthKind);
    }

    // Host owns the authoritative UI turns: seed from persisted turns + this
    // user message, then accumulate streamed events below. The webview is just a
    // renderer, so closing/moving/reopening it never loses or breaks the run.
    let seededTurns: Turn[];
    if (resumeFromCheckpoint && (storedConversation?.turns?.length ?? 0) > 0) {
      seededTurns = reopenInterruptedWorkForResume(dropOpenCheckpoints(storedConversation!.turns));
    } else {
      seededTurns = [
        ...dropOpenCheckpoints(storedConversation?.turns ?? []),
        { role: "user" as const, text, attachments: attachments?.length ? (attachments as any) : undefined, model: modelId, mode: submittedMode, ...(edit?.continuation ? { continuation: edit.continuation } : {}) },
      ];
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const session: RunSession = {
      done, resolveDone,
      abort: new AbortController(),
      stopSignal: {},
      subagentAborts: new Map(),
      pendingQuestions: new Map(),
      pendingApprovals: new Map(),
      turns: applyEvent(seededTurns, { type: "run-status", status: "running" }),
      history,
      contextState,
    };
    this._sessions.set(convId, session);
    this._clearIdleCheckpoint(convId);

    const features = this.featureStore.get();
    const mode = submittedMode;
    // beforeSubmit hooks may veto the prompt entirely.
    {
      const veto = await runBlockingHooks(features.hooks, "beforeSubmit", { prompt: text }, undefined, session.abort.signal);
      if (veto || session.abort.signal.aborted) {
        this._sessions.delete(convId);
        session.resolveDone();
        this._view?.webview.postMessage({ type: "agentEvent", convId, event: { type: "run-status", status: "cancelled" } });
        if (!session.abort.signal.aborted) vscode.window.showWarningMessage(`OpenCursor: prompt blocked by hook — ${veto}`);
        return;
      }
    }

    // Only deliver events to the webview when this conversation is on screen.
    // High-frequency stream events are coalesced so postMessage + applyEvent
    // cannot stall the extension host (looks like stuck tools/subagents).
    type PendingUi = { event: AgentEvent; apply: boolean };
    const uiPending = new Map<string, PendingUi>();
    let uiTimer: ReturnType<typeof setTimeout> | undefined;
    const flushUi = () => {
      uiTimer = undefined;
      if (!uiPending.size) return;
      const batch = [...uiPending.values()];
      uiPending.clear();
      for (const { event, apply } of batch) {
        if (apply) {
          session.turns = applyEvent(session.turns, event as unknown as SharedAgentEvent);
          this._schedulePersistTurns(convId, session);
        }
        this._view?.webview.postMessage({ type: "agentEvent", convId, event });
      }
    };
    // runAgent already coalesces deltas per stream policy before they get here,
    // so this layer only needs to absorb bursts (retries, parallel subagents)
    // without adding a second full interval of latency to every token.
    const scheduleUi = () => {
      if (!uiTimer) uiTimer = setTimeout(flushUi, 16);
    };
    let finalStatus: "finished" | "cancelled" | "error" = "finished";
    let reachedLimit = false;
    const emit = (event: AgentEvent) => {
      if (event.type === "error") {
        SidebarProvider.log.appendLine(`[${new Date().toISOString()}] [agent] ${event.message}`);
      } else if (event.type === "retry") {
        SidebarProvider.log.appendLine(`[${new Date().toISOString()}] [retry ${event.attempt}/${event.max}] ${event.error}`);
      }
      // Maintain authoritative host turns from the same reducer the UI uses, then
      // persist (throttled) so any webview reload restores the live state exactly.
      const ev = event as unknown as SharedAgentEvent;
      if (ev.type === "max-steps") reachedLimit = true;

      // Coalesce stream deltas before applying / posting.
      if (ev.type === "text-delta") {
        const prev = uiPending.get("text");
        if (prev && (prev.event as SharedAgentEvent).type === "text-delta") {
          const p = prev.event as Extract<AgentEvent, { type: "text-delta" }>;
          uiPending.set("text", {
            event: { type: "text-delta", text: p.text + ev.text },
            apply: true,
          });
        } else {
          uiPending.set("text", { event, apply: true });
        }
        scheduleUi();
        return;
      }
      if (ev.type === "thinking-delta") {
        const prev = uiPending.get("think");
        if (prev && (prev.event as SharedAgentEvent).type === "thinking-delta") {
          const p = prev.event as Extract<AgentEvent, { type: "thinking-delta" }>;
          uiPending.set("think", {
            event: { type: "thinking-delta", text: p.text + ev.text },
            apply: true,
          });
        } else {
          uiPending.set("think", { event, apply: true });
        }
        scheduleUi();
        return;
      }
      if (ev.type === "tool-call-args") {
        uiPending.set(`args:${ev.callId}`, { event, apply: true });
        scheduleUi();
        return;
      }
      if (ev.type === "tool-call-progress") {
        uiPending.set(`prog:${ev.callId}`, { event, apply: true });
        scheduleUi();
        return;
      }
      if (ev.type === "subagent-event") {
        const child = ev.event as SharedAgentEvent;
        if (child.type === "text-delta" || child.type === "thinking-delta" || child.type === "tool-call-args") {
          const key =
            child.type === "tool-call-args"
              ? `sub:${ev.callId}:args:${(child as { callId: string }).callId}`
              : `sub:${ev.callId}:${child.type}`;
          if (child.type === "text-delta" || child.type === "thinking-delta") {
            const prev = uiPending.get(key);
            if (prev && (prev.event as SharedAgentEvent).type === "subagent-event") {
              const pe = (prev.event as Extract<AgentEvent, { type: "subagent-event" }>).event;
              if (pe.type === child.type) {
                uiPending.set(key, {
                  event: {
                    type: "subagent-event",
                    callId: ev.callId,
                    event: { type: child.type, text: (pe as { text: string }).text + child.text },
                  },
                  apply: true,
                });
                scheduleUi();
                return;
              }
            }
          }
          uiPending.set(key, { event, apply: true });
          scheduleUi();
          return;
        }
      }

      // Discrete events: flush coalesced stream first (ordering).
      if (uiPending.size) {
        if (uiTimer) { clearTimeout(uiTimer); uiTimer = undefined; }
        flushUi();
      }

      if (ev.type === "run-status") {
        session.turns = applyEvent(session.turns, ev);
        if (ev.status === "finished" || ev.status === "cancelled" || ev.status === "error") {
          session.settled = true;
          finalStatus = ev.status;
          session.turns = forceSettleOpenWork(
            closeTrailingThinking(session.turns),
            ev.status === "error" ? "error" : "cancelled",
          );
          this._persistTurnsNow(convId, session);
        }
        // OS notification when a run completes while the window is unfocused.
        if (ev.status === "finished" && features.notifyOnComplete !== false && !vscode.window.state.focused) {
          vscode.window.showInformationMessage("OpenCursor: Agent finished responding.");
          runHooks(features.hooks, "notification", { message: "Agent finished responding." });
        }
      } else if (ev.type === "usage") {
        // Persist cumulative per-model token usage (Usage & Quota page).
        if (this.featureStore.get().trackUsage !== false) {
          void recordUsage(ev.model ?? stripModelScope(modelId), ev.promptTokens, ev.completionTokens, ev);
        }
        // Persist per-conversation context consumption (composer ring after reload).
        if (!ev.source || ev.source === "parent") void this._store.update(convId, { usedTokens: ev.totalTokens });
      } else if (ev.type === "run-result") {
        session.turns = applyEvent(session.turns, ev);
        this._persistTurnsNow(convId, session);
      } else if (ev.type !== "mode-changed" && ev.type !== "shell-notify") {
        session.turns = applyEvent(session.turns, ev);
        this._schedulePersistTurns(convId, session);
      }
      this._view?.webview.postMessage({ type: "agentEvent", convId, event });
    };

    // Surface the (possibly new) conversation in the tab bar immediately.
    if (this._activeId === convId) await this._store.setActiveId(convId);
    this._sendConversations();

    try {
      this._view?.webview.postMessage({ type: "runStarted", convId, prompt: text, created, turns: session.turns });

      // Local model not yet running → boot it now, showing a loading state in the
      // chat (selecting a model never loads it; only sending a message does).
      const local = this._localModel(modelId);
      if (local) {
        if (!isRunning(local.id)) {
          emit({ type: "shell-notify", message: `Loading ${local.name}…` });
          try {
            await ensureLoaded(local, features.llamacppConfig);
          } catch (e: unknown) {
            logError("local-model.load", e, { model: local.id });
            emit({ type: "error", message: `Failed to load ${local.name}: ${e instanceof Error ? e.message : String(e)}` });
            emit({ type: "run-status", status: "error" });
            return; // `finally` clears the session + persists.
          }
        }
        // The server binds a random port each load — resolve the URL only now.
        prov.baseUrl = serverUrlFor(local, features.llamacppConfig);
      }

      // Generate a short AI title once the provider/server is ready (local
      // models aren't reachable until booted above, so this must run here).
      if (isFirstMessage && text.trim() && features.autoGenerateTitles !== false) {
        this._titleAborts.get(convId)?.abort();
        const titleAbort = new AbortController();
        this._titleAborts.set(convId, titleAbort);
        const abortTitle = () => titleAbort.abort();
        if (session.abort.signal.aborted) abortTitle();
        else session.abort.signal.addEventListener("abort", abortTitle, { once: true });
        generateTitle(prov.baseUrl, apiKey, prov.model, text, prov.anthropic, prov.oauthKind, {
          apiKeyPool: prov.apiKeyPool,
          oauthAccountId: prov.oauthKind ? this._store.getMetadata(convId)?.oauthAccountId : undefined,
          signal: titleAbort.signal,
          onUsage: (event) => {
            if (this.featureStore.get().trackUsage !== false) void recordUsage(event.model ?? prov.model, event.promptTokens ?? 0, event.completionTokens ?? 0, event);
          },
        })
          .then(async (title) => {
            if (title && this._store.has(convId)) {
              await this._store.update(convId, { title });
              this._sendConversations();
            }
          })
          .catch((error) => logError("title.generate", error, { conversationId: convId }))
          .finally(() => {
            session.abort.signal.removeEventListener("abort", abortTitle);
            if (this._titleAborts.get(convId) === titleAbort) this._titleAborts.delete(convId);
          });
      }

      const activeRunId = edit?.runId ?? randomUUID();
      // Synthetic local providers have no configured provider entry to supply their kind.
      const modelKind = prov.oauthKind ?? (prov.providerId === "ollama" || prov.providerId === "llamacpp"
        ? prov.providerId : features.providers.find((p) => p.id === prov.providerId)?.kind);
      let steeringBatch: QueuedMessage[] = [];
      await runAgent({
        workspaceRoot: findWorkspaceRoot(),
        runId: activeRunId,
        goal: this._store.getMetadata(convId)?.goal?.status === "active" ? this._store.getMetadata(convId)?.goal : undefined,
        onGoalUsage: (deltaTokens) => {
          const goal = this._store.getMetadata(convId)?.goal;
          if (goal) void this._store.update(convId, { goal: { ...goal, tokensUsed: goal.tokensUsed + deltaTokens, updatedAt: Date.now() } }).then(() => this._sendWorkflowState());
        },
        onGoalStatus: (status) => {
          const goal = this._store.getMetadata(convId)?.goal;
          if (goal) void this._store.update(convId, { goal: { ...goal, status, updatedAt: Date.now() } }).then(() => this._sendWorkflowState());
        },
        drainSteering: async () => {
          const messages = this._store.getMetadata(convId)?.steeringQueue ?? [];
          if (!messages.length) return [];
          // Delivery cannot outrun persistence. The mailbox remains recoverable
          // until onRunEvent saves it together with the updated model history.
          await this._store.flush();
          if (session.abort.signal.aborted || session.settled) return [];
          const pending = new Set(this._store.getMetadata(convId)?.steeringQueue?.map(item => item.id));
          steeringBatch = messages.filter(item => pending.has(item.id));
          return steeringBatch.map(item => item.text);
        },
        onRunEvent: async (event) => {
          const data = event.data as { runId?: string; text?: string } | undefined;
          if (event.type === "steering" && data?.runId === activeRunId) {
            const applied = steeringBatch.shift();
            if (applied) {
              // Commit consumption before journal I/O can yield to another
              // history save and leave already-applied guidance pending.
              emit({ type: "user-steering", text: applied.text, requestId: applied.id });
              await this._store.update(convId, {
                turns: session.turns, steps: history, contextState,
                steeringQueue: (this._store.getMetadata(convId)?.steeringQueue ?? []).filter(item => item.id !== applied.id),
              });
              this._sendWorkflowState();
            }
          }
          const storage = workspaceStorageDirectory(this.context);
          if (storage) {
            let journal = this._journals.get(convId);
            if (!journal) { journal = new RunJournal(path.join(storage, "runs"), convId); this._journals.set(convId, journal); }
            await journal.append(event);
          }
          await this._store.appendRunEvent(convId, { ...event, runId: edit?.runId ?? convId });
        },
        apiBaseUrl: prov.baseUrl,
        apiKey: apiKey,
        apiKeyPool: prov.apiKeyPool,
        model: prov.model,
        anthropic: prov.anthropic,
        oauthKind: prov.oauthKind,
        oauthAccountId: this._store.getMetadata(convId)?.oauthAccountId,
        mode,
        // The AI receives the text as-is, <attached /> tags included; the
        // resolved context blocks for those tags are appended after it.
        prompt: mentionContext ? `${text}\n\n${mentionContext}` : text,
        attachments,
        history,
        contextState,
        resumeFromCheckpoint,
        changeOwner: { conversationId: convId, runId: `run_${Date.now()}_${Math.random().toString(36).slice(2)}`, turnIndex: seededTurns.length - 1 },
        promptCacheKey: convId,
        maxTokens: settings.maxResponseLength > 0 ? settings.maxResponseLength : undefined,
        maxSteps: features.maxAgentSteps > 0 ? features.maxAgentSteps : undefined,
        autoContinue: features.autoContinue === true,
        quotaGuardPercent: this._store.getMetadata(convId)?.quotaGuard === false ? 0 : features.quotaGuardPercent ?? 2,
        checkpointDir: this._checkpointDirFor(convId),
        stopSignal: session.stopSignal,
        accountSwitchCheckpoints: features.coldStartCheckpoints !== false,
        waitForCheckpointDecision: (info, decisionSignal) => this._waitForCheckpointDecision(convId, info, decisionSignal),
        waitForSubagentCheckpointDecision: features.coldStartCheckpoints === false ? undefined
          : (request, write, decisionSignal) => this._waitForSubagentCheckpointDecision(convId, session, request, write, decisionSignal),
        // Note: modelId (not prov.model — that's the gguf basename for llama.cpp).
        contextTokens: this._contextTokensFor(modelId, modelKind),
        modelParams: optionsToParams(this.featureStore.optionsFor(prov.model, modelKind)),
        systemPromptOverride: this._personaPromptFor(convId, features),
        extraInstructions: settings.systemPrompt,
        enableFileReading: settings.enableFileReading,
        enableTerminalSuggestions: settings.enableTerminalSuggestions,
        enableWorkspaceContext: settings.enableWorkspaceContext,
        enableWebSearch: features.webSearchEnabled !== false,
        enableWebFetch: features.webFetchEnabled !== false,
        codeModeMcpTools: settings.codeModeMcpTools,
        refusalFallbackModels: settings.refusalFallbackModels,
        approve: (toolName, input, callId) => this._approveTool(convId, session, toolName, input, callId),
        customSubagents: features.subagents,
        teams: features.teams,
        activeTeamIds: features.activeTeamIds,
        // When the agent chooses, the configured subagent model is off everywhere (summaries included).
        subagentModel: features.agentChoosesSubagentModel ? "" : features.subagentModel,
        agentChoosesSubagentModel: features.agentChoosesSubagentModel === true,
        availableModels: this._modelsForProvider(prov.providerId, prov.oauthKind),
        resolveModelOptions: (childModel) => {
          if (!childModel.includes("::")) {
            return {
              contextTokens: this._contextTokensFor(childModel, modelKind),
              modelParams: optionsToParams(this.featureStore.optionsFor(childModel, modelKind)),
              maxTokens: settings.maxResponseLength > 0 ? settings.maxResponseLength : undefined,
            };
          }
          const sep = childModel.indexOf("::");
          const scopedProvider = childModel.slice(0, sep);
          const childOauth = (scopedProvider.startsWith("__oauth__:")
            ? (scopedProvider.slice("__oauth__:".length) as oauth.OAuthKind)
            : isOAuthProviderKind(scopedProvider)
              ? (scopedProvider as oauth.OAuthKind)
              : undefined);
          const childKind = childOauth ?? features.providers.find((p) => p.id === scopedProvider)?.kind ?? modelKind;
          const bareChildModel = stripModelScope(childModel);
          const provDef = features.providers.find((p) => p.id === scopedProvider);
          return {
            model: bareChildModel,
            oauthKind: childOauth,
            apiBaseUrl: provDef?.baseUrl,
            anthropic: provDef?.kind === "anthropic",
            contextTokens: this._contextTokensFor(childModel, childKind),
            modelParams: optionsToParams(this.featureStore.optionsFor(bareChildModel, childKind)),
            maxTokens: settings.maxResponseLength > 0 ? settings.maxResponseLength : undefined,
          };
        },
        registerSubagentAbort: (callId, abort) => {
          // Chain aborts (tool kill + nested Task child) so timeout fires both.
          const prev = session.subagentAborts.get(callId);
          session.subagentAborts.set(callId, () => {
            try { prev?.(); } catch { /* ignore */ }
            try { abort(); } catch { /* ignore */ }
          });
        },
        askUser: (callId, _header, _questions, sig) => this._askUser(session, callId, sig),
        waitForQuotaReset: (resumeAt, sig, callId) => this._waitForQuotaReset(session, resumeAt, sig, callId),
        waitForCompactionDecision: (sig, callId) => this._waitForCompactionDecision(session, sig, callId),
        waitIfPaused: (sig) => this._waitIfPaused(convId, session, sig),
        onAfterRun: () => runHooks(features.hooks, "afterRun", { prompt: text }),
        onBeforeShell: (command, hookSignal) => runBlockingHooks(features.hooks, "beforeShell", { command }, undefined, hookSignal ?? session.abort.signal),
        onAfterEdit: (path) => runHooks(features.hooks, "afterEdit", { path }),
        onHook: (event, context, tool, hookSignal) => runBlockingHooks(features.hooks, event, context, tool, hookSignal ?? session.abort.signal),
        signal: session.abort.signal,
        emit,
      });
    } catch (err: unknown) {
      logError("agent.run", err, { conversationId: convId });
      try {
        if (session.abort.signal.aborted) {
          emit({ type: "run-status", status: "cancelled" });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`OpenCursor: Agent failed: ${message}`);
          emit({ type: "error", message } as AgentEvent);
          emit({ type: "run-status", status: "error" });
        }
      } catch { /* emit must never throw out of run */ }
    } finally {
      try {
        // Always settle open tools/subagents and clear hangable waiters.
        for (const abort of session.subagentAborts.values()) {
          try { abort(); } catch { /* ignore */ }
        }
        session.subagentAborts.clear();
        for (const [qid, resolve] of session.pendingQuestions) {
          session.pendingQuestions.delete(qid);
          try { resolve({}); } catch { /* ignore */ }
        }
        for (const p of [...session.pendingApprovals.values()]) {
          try { p.resolve(false); } catch { /* ignore */ }
        }
        // Only force-close still-open work; leave completed tools alone.
        session.turns = forceSettleOpenWork(closeTrailingThinking(session.turns), "cancelled");
        if (session.persistTimer) { clearTimeout(session.persistTimer); session.persistTimer = undefined; }
        await this._store.update(convId, { turns: session.turns, steps: history, contextState });
        if (reachedLimit || this._store.getMetadata(convId)?.goal?.status === "budgetLimited") this._queuePaused.add(convId);
        await this._restorePendingSteering(convId);
      } catch (e: unknown) {
        logError("agent.cleanup", e, { conversationId: convId });
      } finally {
        this._sessions.delete(convId);
        session.resolveDone();
        // A confirmed manual checkpoint is written once the run has stopped, with the writer the user picked.
        if (session.manualCheckpoint && !contextState.handoff && !session.abort.signal.aborted) void this._writeManualCheckpoint(convId, session.manualCheckpoint);
        if (!contextState.handoff) this._scheduleIdleCheckpoint(convId);
        // Queue-driven runs hand off from the drain loop; direct runs (Continue, resume, edit) here.
        else if (!edit?.runId && !session.abort.signal.aborted) {
          void this._consumeHandoff(convId).catch(error => logError("checkpoint.handoff", error, { conversationId: convId }));
        }
        this._sendConversations();
        // Guarantee webview leaves "Working" even if run-status was lost (IDE reopen, stuck subagent).
        this._view?.webview.postMessage({
          type: "agentEvent",
          convId,
          event: { type: "run-status", status: session.abort.signal.aborted ? "cancelled" : finalStatus },
        });
      }
    }
    return session.abort.signal.aborted ? "cancelled" : finalStatus;
  }

  /**
   * Hard-stop a conversation run: parent abort + every subagent, pending
   * approvals/questions, and force-settled UI. Safe to call repeatedly.
   */
  private _cancelSession(convId: string): void {
    this._titleAborts.get(convId)?.abort();
    const session = this._sessions.get(convId);
    if (!session) {
      // Stale UI "Working" with no live session (e.g. after IDE reopen mid-run).
      this._view?.webview.postMessage({
        type: "agentEvent",
        convId,
        event: { type: "run-status", status: "cancelled" },
      });
      return;
    }
    for (const abort of session.subagentAborts.values()) {
      try { abort(); } catch { /* ignore */ }
    }
    for (const [qid, resolve] of session.pendingQuestions) {
      session.pendingQuestions.delete(qid);
      try { resolve({}); } catch { /* ignore */ }
    }
    for (const p of [...session.pendingApprovals.values()]) {
      try { p.resolve(false); } catch { /* ignore */ }
    }
    session.turns = forceSettleOpenWork(closeTrailingThinking(session.turns), "cancelled");
    this._persistTurnsNow(convId, session);
    try {
      if (!session.abort.signal.aborted) session.abort.abort();
    } catch { /* ignore */ }
    // Immediate UI settle so Stop never feels dead while the loop unwinds.
    this._view?.webview.postMessage({
      type: "agentEvent",
      convId,
      event: { type: "run-status", status: "cancelled" },
    });
  }

  private _getHtmlForWebview(webview: vscode.Webview) {
    return renderWebviewHtml(webview, this.context.extensionUri, "sidebar", "OpenCursor Chat");
  }
}
