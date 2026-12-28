/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import type { Turn } from "../../shared/turns";
import type { ApprovalActionType } from "../../agent/approvalPolicy";
import type { Step } from "../../agent/types";
import type { ContextState } from "../../agent/contextState";
import type { CompactionDecision, StopSignal, SubagentCheckpointDecision, SubagentCheckpointWriter } from "../../agent/loopTypes";
import type { SubagentCheckpointPrompt } from "../../shared/chatSession";

/** "Resume now" on a quota wait; `account: ""` switches the chat back to Auto. */
export type QuotaResumeOptions = { callId?: string; model?: string; account?: string };

export type { CheckpointPrompt, SubagentCheckpointPrompt } from "../../shared/chatSession";

/** An in-chat approval request awaiting the user's decision. */
export interface PendingApproval {
  requestId: string;
  convId: string;
  /** Tool call this approval belongs to (renders the prompt on that tool card). */
  callId?: string;
  toolName: string;
  actionType: ApprovalActionType;
  subject: string;
  detail: string;
  /** Suggested allow/deny pattern (command prefix or path glob). */
  suggestion?: string;
  input: any;
}

/** State for one independent agent run, keyed by conversation id. */
export interface RunSession {
  /** Resolves only after the run and its cleanup have finished. */
  done: Promise<void>;
  resolveDone: () => void;
  settled?: boolean;
  abort: AbortController;
  /** Shared with the run and its subagents; setting `requested` stops them at the next boundary with a checkpoint. */
  stopSignal: StopSignal;
  /** Writer the user picked for a manual checkpoint; the host writes it once the run ends. */
  manualCheckpoint?: { model?: string; account?: string };
  subagentAborts: Map<string, () => void>;
  pendingQuestions: Map<string, (answers: Record<string, string[]>) => void>;
  /** In-chat approval requests keyed by requestId. */
  pendingApprovals: Map<string, { info: PendingApproval; resolve: (ok: boolean) => void }>;
  /** Active in-place 429 quota countdown resolvers that wake on "Resume now". */
  quotaWaiters?: Set<(opts?: QuotaResumeOptions) => void>;
  /** Runs paused on a failed context summary, keyed by subagent callId ("" = parent run). */
  compactionWaiters?: Map<string, (decision: CompactionDecision) => void>;
  /** User-requested pause: "pending" until a run reaches a safe boundary and blocks there. */
  pause?: "pending" | "paused";
  /** Boundary waiters released on resume or abort. */
  pauseWaiters?: Set<() => void>;
  /** Authoritative live UI turns, owned by the host so the run survives any webview churn. */
  turns: Turn[];
  /** Live model transcript and checkpoint, saved alongside the rendered turns. */
  history: Step[];
  contextState: ContextState;
  /** Subagents waiting on a checkpoint decision, keyed by prompt id. */
  subagentCheckpoints?: Map<string, { prompt: SubagentCheckpointPrompt; write: SubagentCheckpointWriter; resolve: (decision: SubagentCheckpointDecision) => void }>;
  /** Pending throttled persist timer. */
  persistTimer?: NodeJS.Timeout;
}
