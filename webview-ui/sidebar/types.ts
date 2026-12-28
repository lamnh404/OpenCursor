/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

// Turn model, agent events, and the streaming reducer are shared with the host
// (host owns authoritative state; the webview just renders it).
import type {
  Mode,
  AgentEvent,
  Attachment,
  ToolBlock,
  TextBlock,
  ThinkingBlock,
  ErrorBlock,
  CompactionBlock,
  AssistantBlock,
  UserTurn,
  AssistantTurn,
  Turn,
} from "../../src/shared/turns";
import type { ChatWorkspaceState, ConversationGoal, GoalStatus, QueuedMessage, ReviewTarget } from "../../src/shared/chatSession";
import type { ApprovalPolicy } from "../../src/agent/approvalPolicy";
export type { ApprovalPolicy } from "../../src/agent/approvalPolicy";
import type { CheckpointPrompt, SubagentCheckpointPrompt } from "../../src/shared/chatSession";
export type { CheckpointPrompt, SubagentCheckpointPrompt };
export type {
  Mode,
  AgentEvent,
  Attachment,
  ToolBlock,
  TextBlock,
  ThinkingBlock,
  ErrorBlock,
  CompactionBlock,
  AssistantBlock,
  UserTurn,
  AssistantTurn,
  Turn,
};
export { applyEvent, applyToBlocks, parsePartialArgs, closeTrailingThinking, forceSettleOpenWork, renderMentionTokens, parseMentionTokens } from "../../src/shared/turns";

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: number;
  archivedAt?: number;
  pinnedAt?: number;
  /** Opening user request, shown under the title. */
  preview?: string;
  excerpt?: string;
  /** Per-conversation opt-in to editing assistant text and reasoning. */
  allowModelOutputEdits?: boolean;
}

export interface PersonaInfo {
  id: string;
  name: string;
  description: string;
}

export interface ModelOption {
  key: string;
  label: string;
  description?: string;
  type: "select" | "toggle";
  values?: string[];
  value: string;
}

export type ModelKind = "openai" | "anthropic" | "google" | "openrouter" | "ollama" | "llamacpp" | "mimo" | "atlascloud" | "astraflow" | "claude-code" | "codex" | "antigravity";

export interface ModelDef {
  id: string;
  name: string;
  kind: ModelKind | ModelKind[];
  options: ModelOption[];
  group?: "default" | "other";
  /** Provider display name (for grouping in the picker). */
  providerName?: string;
  /** Provider id this model is served by. */
  providerId?: string;
  /** Bare model id without provider prefix. */
  modelId?: string;
  /** Selectable thinking levels ("none" = disabled); absent for non-reasoning models. */
  thinkingLevels?: string[];
}

export type MentionKind =
  | "file" | "folder" | "code" | "doc" | "git" | "composer"
  | "terminal" | "rule" | "branch_diff" | "link" | "skill";

/** Categories shown in the top-level @ menu; "skills" is reached by typing `/`. */
export type MentionCategory = "files" | "code" | "docs" | "git" | "terminals" | "rules" | "chats" | "branch" | "link" | "skills";

export interface MentionItem {
  path: string;
  name: string;
  kind: MentionKind;
  detail?: string;
}

export interface PendingChangeInfo {
  path: string;
  existedBefore: boolean;
  added?: number;
  removed?: number;
  /** Latest conversation turn index that edited this file (-1 when unowned). */
  lastTurn?: number;
}

// Extension -> webview
export type HistoryPanelSide = "left" | "right";
export type UiPrefs = { chatTextSize: string; motion?: "full" | "system" | "reduced"; submitWithCtrlEnter: boolean; maxTabCount: number; completionSound: boolean; perTabDrafts: boolean; historyPanelSide?: HistoryPanelSide };
/** A subagent team as shown in the composer's Project-mode picker. */
export type TeamInfo = { id: string; name: string; description: string; members: string[] };
/** A connected OAuth account a chat can be pinned to. Ids are "<kind>:<native id>". */
export type OAuthAccountChoice = { id: string; kind: string; label: string; disabled?: boolean };

/** OAuth kind of a picker id such as "__oauth__:claude-code::claude-opus-5-5". */
export function oauthKindOfModel(modelId: string): string | undefined {
  return /^__oauth__:([^:]+)::/.exec(modelId)?.[1];
}
/** An earlier conversation in a continuation chain, shown read-only. */
export interface PreviousConversation { id: string; title: string; turns: Turn[] }
export type InMessage =
  | { type: "initialState"; mode: Mode; selectedModel: string; oauthAccountId?: string; oauthAccounts?: OAuthAccountChoice[]; activeId?: string; turns: Turn[]; previous?: PreviousConversation[]; personas: PersonaInfo[]; activePersonaId: string; hasProviders: boolean; teams?: TeamInfo[]; activeTeamIds?: string[]; refineModel?: string; runningConvIds?: string[]; pausedConvIds?: [string, "pending" | "paused"][]; uiPrefs?: UiPrefs; usedTokens?: number; workspaceState?: ChatWorkspaceState; workspaceRoot?: string; approvalPolicy?: ApprovalPolicy; allowModelOutputEdits?: boolean }
  | { type: "workflowState"; queues: Record<string, QueuedMessage[]>; steeringQueues?: Record<string, QueuedMessage[]>; goals: Record<string, ConversationGoal> }
  | { type: "queueSteeringResult"; convId: string; requestId: string; accepted: boolean }
  | { type: "requestAccepted"; requestId: string; convId: string; created: boolean }
  | { type: "conversationRedirected"; from: string; to: string; fromTurns?: Turn[] }
  | { type: "resendEstimate"; requestId: string; tokens: number; cacheWarm: boolean; changes: number; missing?: boolean }
  | { type: "steeringAccepted"; convId: string }
  | { type: "queueDraft"; convId: string; draft: { text: string; attachments: Attachment[] } }
  | { type: "checkpointPrompt"; convId: string; prompt: CheckpointPrompt | null }
  | { type: "subagentCheckpointPrompt"; convId: string; prompt?: SubagentCheckpointPrompt; id?: string }
  | { type: "conversationSearchResults"; requestId: number; list: ConversationSummary[] }
  | { type: "configState"; personas: PersonaInfo[]; activePersonaId: string; hasProviders: boolean; teams?: TeamInfo[]; activeTeamIds?: string[]; refineModel?: string; oauthAccounts?: OAuthAccountChoice[]; uiPrefs?: UiPrefs; approvalPolicy?: ApprovalPolicy }
  | { type: "promptRefined"; requestId: string; text?: string; error?: string }
  | { type: "modelsFetched"; models: string[]; modelList?: ModelDef[] }
  | { type: "modelSelected"; model: string }
  | { type: "accountSelected"; convId: string; accountId: string }
  | { type: "runPause"; convId: string; state: "off" | "pending" | "paused" }
  | { type: "conversations"; list: ConversationSummary[]; activeId?: string; runningConvIds?: string[] }
  | { type: "loadConversation"; activeId?: string; turns: Turn[]; previous?: PreviousConversation[]; personaId?: string; selectedModel?: string; mode?: Mode; oauthAccountId?: string; usedTokens?: number; running?: boolean; workspaceRoot?: string; allowModelOutputEdits?: boolean }
  | { type: "modelOutputEdited"; convId: string; turns: Turn[] }
  | { type: "error"; convId?: string; message: string }
  | { type: "attachmentsPicked"; attachments: Attachment[] }
  | { type: "fileSearchResults"; requestId: number; items: MentionItem[] }
  | { type: "mentionSearchResults"; requestId: number; kind: MentionCategory; items: MentionItem[] }
  | { type: "insertMention"; mention: MentionItem }
  | { type: "pasteResolved"; requestId: number; mention?: MentionItem }
  | { type: "pendingChanges"; changes: PendingChangeInfo[] }
  | { type: "runStarted"; convId: string; prompt: string; created?: boolean; turns?: Turn[] }
  | { type: "agentEvent"; convId: string; event: AgentEvent }
  | { type: "questionAnswered"; convId: string; callId: string; answers: Record<string, string[]> }
  | { type: "approvalRequest"; convId: string; request: ApprovalRequestInfo }
  | { type: "approvalResolved"; convId: string; requestId: string; approved: boolean }
  | { type: "fileIcon"; filename: string; icon?: FileIconInfo };

/** Icon resolved from the IDE's active file-icon theme (data-URI assets). */
export type FileIconInfo =
  | { kind: "img"; src: string }
  | { kind: "font"; fontFamily: string; src: string; format: string; char: string; color?: string; size?: string };

export type ApprovalActionType = "shell" | "edits" | "delete" | "mcp" | "web" | "outside";
export type ApprovalMode = "allow" | "ask" | "review" | "deny";

export interface ApprovalRequestInfo {
  requestId: string;
  convId: string;
  /** Tool call this approval belongs to, so the prompt renders on that tool card. */
  callId?: string;
  toolName: string;
  actionType: ApprovalActionType;
  subject: string;
  detail: string;
  suggestion?: string;
}

// webview -> extension
export type OutMessage =
  | { type: "ready" }
  | { type: "sendMessage"; convId?: string | null; text: string; attachments?: Attachment[]; fromIndex?: number; model?: string; mode?: Mode; revertFiles?: boolean; requestId?: string; oauthAccountId?: string }
  | { type: "updateChatWorkspace"; state: Partial<ChatWorkspaceState> }
  | { type: "queueAction"; convId: string; id: string; action: "remove" | "run" | "resume429" | "steer" | "up" | "down" | "edit"; model?: string; account?: string }
  | { type: "steerMessage"; convId: string; text: string }
  | { type: "forkConversation"; id: string; atIndex?: number }
  | { type: "copyConversationId"; id: string }
  | { type: "archiveConversation"; id: string; archived: boolean }
  | { type: "pinConversation"; id: string; pinned: boolean }
  | { type: "searchConversations"; query: string; archived: boolean; requestId: number }
  | { type: "setGoal"; convId?: string; objective: string; tokenBudget?: number }
  | { type: "setGoalStatus"; convId: string; status: GoalStatus }
  | { type: "startReview"; target: ReviewTarget }
  | { type: "createWorktreeConversation"; title?: string }
  | { type: "continueRun"; always?: boolean }
  | { type: "resumeQuotaWait"; convId?: string; callId?: string; model?: string; account?: string }
  | { type: "resumeCheckpoint"; convId?: string; callId?: string; model?: string; account?: string }
  | { type: "resolveCompaction"; convId?: string; callId?: string; action: "retry" | "trim"; model?: string; thinkingLevel?: string }
  | { type: "revertToMessage"; index: number; revertFiles?: boolean }
  | { type: "estimateResend"; requestId: string; convId: string; index: number; text: string }
  | { type: "editPrevious"; fromConvId: string; convId: string; fromIndex: number; text: string; attachments?: Attachment[]; model?: string; account?: string; mode?: Mode; revertFiles?: boolean; restore?: boolean }
  | { type: "browseAttachments" }
  | { type: "openSettings"; section?: string }
  | { type: "setApprovalPreset"; preset: "ask" | "review" | "allow" }
  | { type: "openBrowserTab"; url?: string }
  | { type: "exportConversation"; convId?: string }
  | { type: "newConversation"; personaId?: string }
  | { type: "setPersona"; personaId: string }
  | { type: "selectConversation"; id: string }
  | { type: "deleteConversation"; id: string }
  | { type: "setModelOutputEditing"; convId: string; enabled: boolean }
  | { type: "editModelOutput"; convId: string; turnIndex: number; blockIndex: number; kind: "text" | "thinking" | "steering"; previousText: string; text: string }
  | { type: "cancelRun"; convId?: string }
  | { type: "setPause"; convId?: string; paused: boolean }
  | { type: "cancelSubagent"; callId: string; reason?: "timeout" | "user" }
  | { type: "answerQuestion"; callId: string; answers: Record<string, string[]> }
  | { type: "resolveApproval"; requestId: string; approve?: boolean; pattern?: string; addPattern?: "allow" | "deny"; setMode?: ApprovalMode }
  | { type: "setMode"; mode: Mode; convId?: string }
  | { type: "setActiveTeams"; teamIds: string[] }
  | { type: "setRefineModel"; model: string }
  | { type: "refinePrompt"; requestId: string; text: string; fallbackModel?: string }
  | { type: "cancelRefine" }
  | { type: "fetchModels" }
  | { type: "selectModel"; model: string; convId?: string }
  | { type: "selectAccount"; accountId: string; convId?: string }
  | { type: "saveModelOptions"; modelId: string; options: ModelOption[] }
  | { type: "resetModelOptions"; modelId: string }
  | { type: "searchFiles"; query: string; requestId: number }
  | { type: "searchMentions"; kind: MentionCategory; query: string; requestId: number }
  | { type: "openFile"; path: string; startLine?: number; endLine?: number }
  | { type: "openCheckpoint"; path: string }
  | { type: "createCheckpoint"; convId?: string }
  | { type: "setCheckpointDisabled"; convId: string; path: string; disabled: boolean }
  | { type: "checkpointDecision"; convId: string; choice: "checkpoint" | "send" | "retry" | "cancel"; model?: string; account?: string }
  | { type: "subagentCheckpointDecision"; convId: string; id: string; choice: "checkpoint" | "skip" | "cancel"; model?: string; account?: string }
  | { type: "openMention"; kind: MentionKind; path: string }
  | { type: "acceptChange"; path: string }
  | { type: "rejectChange"; path: string }
  | { type: "acceptAllChanges" }
  | { type: "rejectAllChanges" }
  | { type: "diffChange"; path: string }
  | { type: "logError"; message: string; info?: string }
  | { type: "openLog" }
  | { type: "getFileIcon"; filename: string }
  | { type: "resolvePastedCode"; text: string; requestId: number };

