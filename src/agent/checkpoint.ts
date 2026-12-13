/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { OAuthKind } from "./oauth/types";
import type { Collaborator } from "./collaborationState";
import type { Step } from "./types";

const FIVE_MINUTES = 5 * 60_000;
const ONE_HOUR = 60 * 60_000;

/** Prompt-cache lifetime the provider grants this run's requests. */
export function cacheTtlMs(oauthKind?: OAuthKind | string): number {
  // Claude subscription requests mark every breakpoint `ttl: "1h"` (see oauth/claude.ts).
  return oauthKind === "claude-code" ? ONE_HOUR : FIVE_MINUTES;
}

/** Treat a cache as cold slightly before its nominal expiry; a request in flight can outlive it. */
const COLD_MARGIN_MS = 60_000;
export function isCacheCold(lastReplyAt: number | undefined, ttlMs: number, now = Date.now()): boolean {
  if (!lastReplyAt) return false;
  return now - lastReplyAt >= ttlMs - COLD_MARGIN_MS;
}

/** When the idle precompute should run, or undefined when it is not worth it. */
export function idleCheckpointDelay(state: { lastPromptAt?: number; lastPromptTokens?: number; cacheTtlMs?: number } | undefined, now = Date.now()): number | undefined {
  if (!state?.lastPromptAt || !state.cacheTtlMs || (state.lastPromptTokens ?? 0) < IDLE_CHECKPOINT_MIN_TOKENS) return undefined;
  const due = state.lastPromptAt + state.cacheTtlMs * IDLE_CHECKPOINT_FRACTION;
  // Past expiry the cache is already cold; a checkpoint then costs a full resend.
  if (now >= state.lastPromptAt + state.cacheTtlMs - COLD_MARGIN_MS) return undefined;
  return Math.max(0, due - now);
}

/** Idle precompute fires at this fraction of the cache lifetime, while the prefix is still cached. */
export const IDLE_CHECKPOINT_FRACTION = 0.9;
/** Below this context size a cold resend costs less than writing a checkpoint nobody may read. */
export const IDLE_CHECKPOINT_MIN_TOKENS = 100_000;

export type ContinuationReason = "quota-guard" | "idle" | "manual" | "account-switch";

export { CHECKPOINT_REASON_LABEL, CONTINUATION_LABEL } from "../shared/turns";

/** What one account's prompt cache last held for a conversation. */
export interface AccountCachePoint {
  at: number;
  ttlMs: number;
  /** Length of the lossless transcript the account last received. */
  steps: number;
  tokens: number;
}

export type SwitchDecision = "continue" | "checkpoint" | "cold";

/**
 * Whether moving a conversation to another account is worth a checkpoint.
 * A checkpoint is only cheap while the account being left still holds the cache.
 */
export function decideAccountSwitch(input: { from?: AccountCachePoint; to?: AccountCachePoint; contextTokens: number; tokensSince: number; now?: number }): SwitchDecision {
  const now = input.now ?? Date.now();
  const warm = (point?: AccountCachePoint) => !!point && !isCacheCold(point.at, point.ttlMs, now);
  const fullPrice = warm(input.to) ? input.tokensSince : input.contextTokens;
  if (fullPrice < IDLE_CHECKPOINT_MIN_TOKENS) return "continue";
  return warm(input.from) ? "checkpoint" : "cold";
}

/**
 * Appended after the cached conversation, so the request reads the whole
 * prefix from cache and only this instruction and the reply are billed fully.
 */
export const CHECKPOINT_INSTRUCTION = [
  "Write a continuation checkpoint for this session now. Do not call any tools; reply with the checkpoint only.",
  "A fresh session will receive this checkpoint as its only context, so it must stand alone: no references to \"above\" or \"earlier\".",
  "Use exactly these Markdown sections, with concise bullets:",
  "## Goal — the user's overall objective in their words.",
  "## Constraints and preferences — explicit user instructions, restrictions and style rules still in force.",
  "## Decisions — choices made and why, including approaches rejected.",
  "## Done — completed work with exact file paths and verification results (commands run and their outcomes).",
  "## In progress — what was happening when the checkpoint was taken, including partial edits.",
  "## Remaining — ordered list of the work still to do.",
  "## Subagents — each collaborator id, its task, status and what it still owes (omit if none).",
  "## Key facts — paths, symbols, commands, errors and values the next session must not rediscover.",
  "## Next step — the single concrete action to take first.",
  "Distinguish verified facts from assumptions. Do not invent details. Omit file bodies and reasoning traces.",
].join("\n");

export const CHECKPOINT_MAX_TOKENS = 4096;

export interface CheckpointRecord {
  path: string;
  at: number;
  agentId?: string;
  reason: ContinuationReason;
}

/** `<workspace>/.opencursor/checkpoints/<chain>`; a chain spans a conversation and its continuations. */
export function checkpointDirectory(baseDir: string, chainId: string): string {
  return path.join(baseDir, chainId.replace(/[^\w.-]/g, "_"));
}

/** Timestamped names sort chronologically and never collide between parent and subagents. */
export async function writeCheckpointFile(dir: string, options: { agentId?: string; title?: string; reason: ContinuationReason; content: string; at?: number }): Promise<CheckpointRecord> {
  const at = options.at ?? Date.now();
  await fs.mkdir(dir, { recursive: true });
  // Checkpoints are session state, never source; keep them out of version control.
  const ignore = path.join(path.dirname(dir), ".gitignore");
  await fs.writeFile(ignore, "*\n", { flag: "wx" }).catch(() => {});
  const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
  const who = options.agentId ? `agent-${options.agentId.replace(/[^\w.-]/g, "_")}` : "main";
  const file = path.join(dir, `${stamp}-${who}.md`);
  const header = [
    `<!-- OpenCursor checkpoint · ${options.reason} · ${new Date(at).toISOString()}${options.agentId ? ` · subagent ${options.agentId}` : ""} -->`,
    options.title ? `# Checkpoint: ${options.title}` : "# Checkpoint",
    "",
  ].join("\n");
  await fs.writeFile(file, `${header}${options.content.trim()}\n`, "utf8");
  return { path: file, at, agentId: options.agentId, reason: options.reason };
}

export async function readCheckpoint(file: string): Promise<string | undefined> {
  try { return await fs.readFile(file, "utf8"); } catch { return undefined; }
}

const REASON_TEXT: Record<ContinuationReason, string> = {
  "quota-guard": "The previous conversation was paused automatically when the usage quota neared its limit, and this conversation starts after the quota reset.",
  idle: "The previous conversation was idle long enough for its prompt cache to expire, so it continues here from a checkpoint instead of resending the full history.",
  manual: "The previous conversation was stopped with a manual checkpoint, and it continues here from that checkpoint.",
  "account-switch": "The previous conversation moved to another account, which has no prompt cache for it, so it continues here from a checkpoint.",
};

/** Paused subagents the new parent may resume by id. */
export interface CarriedAgent { id: string; title: string; status: Collaborator["status"]; checkpoint?: string }

/** The visible first user message of a continuation conversation. */
export function buildContinuationMessage(options: {
  reason: ContinuationReason;
  checkpoint: string;
  checkpointPath: string;
  checkpointDir: string;
  agents: CarriedAgent[];
  request?: string;
}): string {
  const paused = options.agents.filter((agent) => agent.status !== "completed");
  const done = options.agents.filter((agent) => agent.status === "completed");
  const lines = [
    `Continue this work from the checkpoint below. ${REASON_TEXT[options.reason]}`,
    "",
    `Latest checkpoint: ${options.checkpointPath}`,
    `Earlier checkpoints may exist in ${options.checkpointDir} (sorted by time; subagent checkpoints are named agent-<id>). Read them only when this checkpoint is missing a detail you need.`,
    "Before editing, confirm the current state of files the checkpoint lists as changed or in progress; do not repeat completed work.",
  ];
  if (paused.length) {
    lines.push("", "Subagents paused with the previous conversation keep their ids and progress. Resume one with Task {\"resume\": \"<id>\", \"prompt\": \"Continue from your checkpoint.\"}, or leave it if its work is no longer needed:");
    for (const agent of paused) lines.push(`- ${agent.id}: ${agent.title}${agent.checkpoint ? ` (checkpoint: ${agent.checkpoint})` : " (no checkpoint; it resumes from its saved history)"}`);
  }
  if (done.length) {
    lines.push("", "Completed subagents (results are already reflected in the checkpoint):");
    for (const agent of done) lines.push(`- ${agent.id}: ${agent.title}`);
  }
  lines.push("", "<checkpoint>", options.checkpoint.trim(), "</checkpoint>");
  if (options.request?.trim()) lines.push("", "New request:", options.request.trim());
  return lines.join("\n");
}

function firstRequest(history: Step[]): string | undefined {
  const first = history.find((step) => step.kind === "user" && !step.synthetic);
  return first?.kind === "user" ? first.text : undefined;
}

/** A resumed subagent with no usable checkpoint asks before replaying a history at least this large uncached. */
export const SUBAGENT_RESUME_PROMPT_MIN_TOKENS = 20_000;

/** A paused subagent's history shrinks to its task and its checkpoint, so resuming it starts small. */
export function checkpointResumeHistory(history: Step[], checkpointPath: string, checkpoint: string): Step[] {
  const task = firstRequest(history);
  const clipped = task && task.length > 6000 ? `${task.slice(0, 6000)}\n… [task text truncated]` : task;
  return [{ kind: "user", text: `${clipped ? `Your task:\n${clipped}\n\n` : ""}You were paused and your earlier work is summarized in this checkpoint (${checkpointPath}). Continue from it; verify files before editing and do not repeat completed work.\n\n<checkpoint>\n${checkpoint.trim()}\n</checkpoint>` }];
}

/**
 * Collaborators move to the continuation with their ids. A paused agent's
 * history shrinks to its own checkpoint, so resuming it starts small too.
 */
export async function carryCollaborators(agents: Collaborator[] | undefined): Promise<{ agents: Collaborator[]; carried: CarriedAgent[] }> {
  const out: Collaborator[] = [];
  const carried: CarriedAgent[] = [];
  for (const agent of agents ?? []) {
    const task = firstRequest(agent.history);
    const clipped = task && task.length > 6000 ? `${task.slice(0, 6000)}\n… [task text truncated]` : task;
    let history: Step[];
    if (agent.status === "completed") {
      history = [
        ...(clipped ? [{ kind: "user" as const, text: clipped }] : []),
        ...(agent.result ? [{ kind: "assistant" as const, text: agent.result, calls: [] }] : []),
      ];
    } else {
      const checkpoint = agent.checkpoint && agent.checkpoint !== agent.historyFromCheckpoint ? await readCheckpoint(agent.checkpoint) : undefined;
      history = checkpoint ? checkpointResumeHistory(agent.history, agent.checkpoint!, checkpoint) : agent.history;
    }
    out.push({ ...agent, status: agent.status === "running" ? "interrupted" : agent.status, history, mailbox: [...agent.mailbox], updatedAt: Date.now(),
      ...(history !== agent.history && agent.status !== "completed" ? { historyFromCheckpoint: agent.checkpoint, lastPromptTokens: undefined, lastPromptAt: undefined } : {}) });
    carried.push({ id: agent.id, title: agent.title, status: agent.status === "running" ? "interrupted" : agent.status, checkpoint: agent.checkpoint });
  }
  return { agents: out, carried };
}
