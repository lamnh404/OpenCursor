/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import type { SamplingParams, ModelParams } from "./provider";
import type { OAuthKind } from "./oauth";
import type { AskQuestionItem } from "./tools";
import type { AgentEvent, Attachment, Mode, Step } from "./types";
import type { SubagentDef } from "../stores/featureStore";
import type { TeamDef } from "./teams";
import type { ContextState } from "./contextState";

/** User's answer to a failed context summarization. Omitted fields fall back to the automatic choice. */
export type CompactionDecision =
	| { action: "retry"; model?: string; thinkingLevel?: string }
	| { action: "trim" };

/** A user's "Resume now" on a quota wait, optionally switching model and/or OAuth account. */
export type QuotaWake = { action: "manual"; model?: string; account?: string };

/** A request to stop at the next safe boundary and checkpoint; one object is shared by a run and its subagents. */
export interface StopSignal {
	requested?: "manual" | "account-switch";
	/** Manual stop whose checkpoint the host writes after the run, with the model and account the user picked. */
	hostWrites?: boolean;
}

/** User's answer when the failing account could not write its own checkpoint. */
export type CheckpointDecision =
	| { action: "retry" }
	| { action: "checkpoint"; record?: import("./checkpoint").CheckpointRecord };

/**
 * A subagent checkpoint the user decides about: one that failed when the
 * subagent paused, or a resume that would replay an uncached history.
 */
export interface SubagentCheckpointRequest {
	agentId: string;
	/** Task card the decision belongs to. */
	callId?: string;
	title: string;
	kind: "pause-failed" | "resume-cold";
	/** Approximate uncached read without a checkpoint. */
	tokens: number;
	/** Defaults offered for writing it (`account: ""` = Auto). */
	model: string;
	account: string;
	/** Why the previous attempt to write it failed. */
	error?: string;
}

/** `checkpoint` carries the record written through the supplied writer; `cancel` on a resume reports back to the parent. */
export type SubagentCheckpointDecision =
	| { action: "checkpoint"; record: import("./checkpoint").CheckpointRecord }
	| { action: "skip" }
	| { action: "cancel" };

/** Writes the subagent's checkpoint with the picked model and account (`""` = Auto). */
export type SubagentCheckpointWriter = (pick: { model?: string; account?: string }) => Promise<{ record?: import("./checkpoint").CheckpointRecord; error?: string }>;

/** Every input needed to drive a single {@link runAgent} run. */
export interface RunAgentOptions {
	workspaceRoot?: string;
	executionProfile?: import("./execution").ExecutionProfile;
	/** Host capability ceiling, inherited by every child. */
	unavailableTools?: string[];
	runId?: string;
	goal?: { objective: string; status: string; tokenBudget?: number; tokensUsed: number };
	onGoalUsage?: (deltaTokens: number) => void;
	onGoalStatus?: (status: "active" | "paused" | "blocked" | "budgetLimited" | "complete") => void;
	/** Internal parent budget ceiling, shared by concurrently running children. */
	budgetExhausted?: () => boolean;
	drainSteering?: () => string[] | Promise<string[]>;
	onRunEvent?: (event: { type: string; at: number; data?: unknown }) => Promise<void>;
	apiBaseUrl: string;
	apiKey: string;
	/** Live same-provider credential pool, shared by child and summary requests. */
	apiKeyPool?: import("./provider/apiKeyPool").ApiKeyPool;
	model: string;
	mode: Mode;
	prompt: string;
	attachments?: Attachment[];
	history: Step[];
	/** Mutable working-memory checkpoint; persist beside the full transcript. */
	contextState?: ContextState;
	/** Continue directly from the existing `history` checkpoint without appending a new user step (429 resume path). */
	resumeFromCheckpoint?: boolean;
	changeOwner?: import("../stores/pendingChanges").ChangeOwner;
	/** Stable conversation key for transports that support prompt cache routing. */
	promptCacheKey?: string;
	/** Conversation owner for retained terminal evidence, shared by parent and children. */
	shellOwnerKey?: string;
	maxTokens?: number;
	/** Max loop steps before pausing (0/undefined = default 200). */
	maxSteps?: number;
	/** Keep going past the step limit instead of pausing. */
	autoContinue?: boolean;
	/** Model context window (tokens). History is trimmed to fit, reserving maxTokens for the reply. */
	contextTokens?: number;
	sampling?: SamplingParams;
	modelParams?: ModelParams;
	anthropic?: boolean;
	/** OAuth account provider (Claude Code / Codex) for this run. */
	oauthKind?: OAuthKind;
	/** Chat pinned to one OAuth account of `oauthKind`; ignored for other providers. */
	oauthAccountId?: string;
	systemPromptOverride?: string;
	extraInstructions?: string;
	enableFileReading: boolean;
	enableTerminalSuggestions: boolean;
	enableWorkspaceContext?: boolean;
	enableWebSearch?: boolean;
	enableWebFetch?: boolean;
	/**
	 * MCP tool patterns (`mcp__server__tool`, `*` wildcard) the agent may call
	 * from the local code sandbox (RunMcpCode). Empty = Code Mode disabled.
	 */
	codeModeMcpTools?: string[];
	/**
	 * Models tried in order when the active model's safety classifier refuses a
	 * request (bare ids stay on the current provider; `provider::model` switches).
	 * Empty = surface the refusal without switching.
	 */
	refusalFallbackModels?: string[];
	approve?: (toolName: string, input: any, callId?: string) => Promise<boolean | { approved: false; blockedSubject: string }>;
	isSubagent?: boolean;
	/** Read-only parent brief and original user requests for a delegated run. */
	inheritedContext?: { instructions: string; userRequests: string; summary?: string };
	customSubagents?: SubagentDef[];
	/** All configured subagent teams. */
	teams?: TeamDef[];
	/** Teams assigned to this run (Project mode). */
	activeTeamIds?: string[];
	/** Default model for subagents ("" = inherit this run's model). */
	subagentModel?: string;
	/**
	 * The agent picks each subagent's model from `availableModels` (else the chat
	 * model); configured subagent models are ignored.
	 */
	agentChoosesSubagentModel?: boolean;
	/** Model ids selectable for this run's provider; a Task model outside this list is ignored. */
	availableModels?: string[];
	/** Resolve options and provider routing for a different child/summary/resumed model. */
	resolveModelOptions?: (model: string) =>
		| Partial<Pick<RunAgentOptions, "model" | "apiBaseUrl" | "apiKey" | "apiKeyPool" | "anthropic" | "oauthKind" | "contextTokens" | "maxTokens" | "modelParams" | "sampling">>
		| Promise<Partial<Pick<RunAgentOptions, "model" | "apiBaseUrl" | "apiKey" | "apiKeyPool" | "anthropic" | "oauthKind" | "contextTokens" | "maxTokens" | "modelParams" | "sampling">>>;
	/** Called when a subagent starts, so the UI can offer a per-subagent stop. */
	registerSubagentAbort?: (callId: string, abort: () => void) => void;
	/** Ask the user clarifying questions via the chat UI (ask_question tool). */
	askUser?: (callId: string, header: string | undefined, questions: AskQuestionItem[], signal?: AbortSignal) => Promise<Record<string, string[]>>;
	/** Pause in-place on 429 quota exhaustion until `resumeAt` or manual user resume (optionally switching model). */
	/** A manual wake may switch model and/or OAuth account (`account: ""` = Auto, balanced). */
	waitForQuotaReset?: (resumeAt: number, signal: AbortSignal, callId?: string) => Promise<"timer" | "manual" | QuotaWake>;
	/** Pause after a failed context summary until the user retries or accepts trimming. Absent = trim immediately. */
	waitForCompactionDecision?: (signal: AbortSignal, callId?: string) => Promise<CompactionDecision>;
	/**
	 * Called at safe boundaries (before each step, before each tool call). Resolves
	 * immediately unless the user paused the run; then it resolves on resume or abort.
	 * It never rejects, so callers keep their normal abort handling.
	 */
	waitIfPaused?: (signal: AbortSignal, callId?: string) => Promise<void>;
	/**
	 * Stop every agent at a safe boundary once an OAuth quota window falls to this
	 * remaining percentage (0/undefined = off), checkpoint, and wait for the reset.
	 */
	quotaGuardPercent?: number;
	/** Internal: the guard shared by a parent run and its subagents. */
	quotaGuard?: import("./quotaGuard").QuotaGuard;
	/** Directory that receives checkpoint files for this conversation chain. */
	checkpointDir?: string;
	/** Collaborator id of a subagent run; names its checkpoint files. */
	agentId?: string;
	/** Only write a checkpoint from the saved history (idle precompute); no new turn. */
	checkpointOnly?: boolean;
	/** Why a `checkpointOnly` run writes its checkpoint; defaults to idle. */
	checkpointReason?: import("./checkpoint").ContinuationReason;
	/** Internal: account that last served this subagent; its requests prefer it. */
	servingAccount?: string;
	/** Internal: a subagent reports the account that served its request. */
	onServingAccount?: (accountId: string) => void;
	/** Internal: a subagent reports the size and time of its last request, which its prompt cache holds. */
	onPromptCache?: (cache: { at: number; tokens: number; ttlMs: number }) => void;
	/** Internal: a subagent stopped at a checkpoint boundary reports its checkpoint here; `why` replaces the quota-rule wording. */
	onQuotaGuardPause?: (checkpoint?: import("./checkpoint").CheckpointRecord, why?: string, reason?: import("./checkpoint").ContinuationReason) => void;
	/** Set `requested` to stop the run tree at the next boundary with a checkpoint. */
	stopSignal?: StopSignal;
	/** Checkpoint on the failing account before an unpinned chat moves to another one. */
	accountSwitchCheckpoints?: boolean;
	/** The failing account could not write the checkpoint: retry it, or supply a checkpoint written elsewhere. Absent = fail over. */
	waitForCheckpointDecision?: (info: { tokens: number; error: string }, signal: AbortSignal) => Promise<CheckpointDecision>;
	/** Ask about a subagent checkpoint that failed at a pause, or a cold resume without one. Absent = replay the saved history. */
	waitForSubagentCheckpointDecision?: (request: SubagentCheckpointRequest, write: SubagentCheckpointWriter, signal: AbortSignal) => Promise<SubagentCheckpointDecision>;
	/** Internal: account lookup for a move; tests inject it. */
	findNextAccount?: typeof import("./oauth").nextAvailableAccount;
	onAfterRun?: () => void;
	/** Blocking before-shell hook: resolves with a block reason to veto the command. */
	onBeforeShell?: (command: string, signal?: AbortSignal) => Promise<string | undefined> | void;
	onAfterEdit?: (path: string) => void;
	/**
	 * Generic hook trigger for the remaining events (beforeMcp, beforeReadFile, subagentStop, preCompact).
	 * For blocking "before" events the resolved string (if any) vetoes the action.
	 */
	onHook?: (event: import("../integrations/hooksRunner").TriggerEvent, context: Record<string, string>, tool?: string, signal?: AbortSignal) => Promise<string | undefined> | void;
	signal: AbortSignal;
	emit: (e: AgentEvent) => void;
}
