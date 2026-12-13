/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { createHash, type Hash } from "node:crypto";
import type { Step } from "./types";
import type { TodoItem } from "./tools/types";

/** The model-facing replacement for the first `throughStep` transcript steps. */
export interface ContextCheckpoint {
  version: 1;
  throughStep: number;
  prefixDigest: string;
  steps: Step[];
}

/** Compaction snapshots retained so an edit before the latest one can reuse an earlier summary. */
export const MAX_COMPACTION_SNAPSHOTS = 6;

/** Saved working context, separate from the lossless chat transcript. */
export interface ContextState {
  agents?: import("./collaborationState").Collaborator[];
  checkpoint?: ContextCheckpoint;
  /** One snapshot per compaction, oldest first; the newest one still valid for a truncated transcript is restored. */
  compactions?: ContextCheckpoint[];
  todos?: TodoItem[];
  /** Calibrated provider token-to-estimate ratio, persisted across turns to prevent step-0/step-1 compaction whiplash. */
  promptTokenRatio?: number;
  /** Timestamp (epoch ms) of the last prompt usage report, used to detect expired prompt caches. */
  lastPromptAt?: number;
  /** Prompt-cache lifetime of the last request's provider. */
  cacheTtlMs?: number;
  /** Context occupancy (tokens) of the last request; sizes the idle-checkpoint decision. */
  lastPromptTokens?: number;
  /** Account id that served the last request. */
  servingAccount?: string;
  /** Per account, what its prompt cache last held; valid only while the sent prefix is unchanged. */
  accountCache?: Record<string, import("./checkpoint").AccountCachePoint>;
  /** Checkpoint written ahead of need (idle, manual, account switch); used when the next message continues from it. */
  savedCheckpoint?: import("./checkpoint").CheckpointRecord;
  /** @deprecated Read-only fallback for conversations saved before `savedCheckpoint`. */
  idleCheckpoint?: import("./checkpoint").CheckpointRecord;
  /** Set by a run that ended to continue in a new conversation; consumed by the host. */
  handoff?: {
    reason: import("./checkpoint").ContinuationReason;
    checkpoint: import("./checkpoint").CheckpointRecord;
    /** Model/account chosen on a manual wake; the continuation uses them. */
    model?: string;
    account?: string;
    /** Account the continuation should be served by after a forced or automatic move. */
    servingAccount?: string;
  };
}

function prefixDigest(history: Step[], count: number): string {
  const hash = createHash("sha256");
  for (let i = 0; i < count; i++) hash.update(JSON.stringify(history[i])).update("\n");
  return hash.digest("hex");
}

/**
 * Running digest per transcript array. The lossless transcript only grows and
 * steps are replaced rather than mutated, so a checkpoint saved on every step of
 * a long run extends the previous hash instead of re-serializing every earlier
 * step (with its full tool output and images) again.
 */
const runningDigests = new WeakMap<Step[], { steps: Step[]; hash: Hash }>();

function extendDigest(history: Step[], count: number): string {
  const cached = runningDigests.get(history);
  let reuse = !!cached && cached.steps.length <= count;
  // Any replaced, inserted or removed step invalidates the running hash.
  for (let i = 0; reuse && i < cached!.steps.length; i++) reuse = cached!.steps[i] === history[i];
  const steps = reuse ? cached!.steps : [];
  const hash = reuse ? cached!.hash : createHash("sha256");
  for (let i = steps.length; i < count; i++) {
    hash.update(JSON.stringify(history[i])).update("\n");
    steps.push(history[i]);
  }
  runningDigests.set(history, { steps, hash });
  return hash.copy().digest("hex");
}

function validFor(history: Step[], saved: ContextCheckpoint | undefined): saved is ContextCheckpoint {
  return !!saved && saved.version === 1 && Number.isSafeInteger(saved.throughStep) && saved.throughStep >= 1 &&
    saved.throughStep <= history.length && Array.isArray(saved.steps) &&
    saved.prefixDigest === prefixDigest(history, saved.throughStep);
}

/** A retry, edited request or truncated transcript invalidates an old summary. */
export function restoreContext(history: Step[], state?: ContextState): Step[] {
  let saved = state?.checkpoint;
  if (!validFor(history, saved) && state?.compactions?.length) {
    // The working checkpoint no longer matches (e.g. an edited step it covered);
    // an earlier compaction that still matches beats resending everything.
    const fallback = state.compactions.filter((c) => validFor(history, c)).at(-1);
    if (fallback) {
      state.checkpoint = fallback;
      state.compactions = state.compactions.filter((c) => c.throughStep <= fallback.throughStep);
      saved = fallback;
    }
  }
  if (!validFor(history, saved)) {
    if (state && saved) {
      state.checkpoint = undefined;
      state.compactions = undefined;
      state.todos = undefined;
      state.promptTokenRatio = undefined;
      state.lastPromptAt = undefined;
      state.accountCache = undefined;
    }
    return [...history];
  }
  return [...saved.steps, ...history.slice(saved.throughStep)];
}

/**
 * Replace the working checkpoint. With `compacted`, the same snapshot is also kept
 * as a compaction point (bounded) so an edit before a later compaction can reuse it.
 */
export function saveContext(history: Step[], steps: Step[], state: ContextState, compacted = false): void {
  state.checkpoint = {
    version: 1,
    throughStep: history.length,
    prefixDigest: extendDigest(history, history.length),
    steps: [...steps],
  };
  if (compacted) {
    const kept = (state.compactions ?? []).filter((c) => c.throughStep < history.length);
    state.compactions = [...kept, state.checkpoint].slice(-MAX_COMPACTION_SNAPSHOTS);
    // A compaction rewrites the prefix, so no account's cache matches it any more.
    state.accountCache = undefined;
  }
}

/**
 * Context to keep when the transcript is cut back to `steps` (edit, resend, revert):
 * the newest compaction that only covers kept steps becomes the working checkpoint,
 * so the run sends that summary plus the messages after it instead of the full history.
 * Everything tied to the dropped tail (todos, agents, cache timing) is discarded.
 */
export function truncateContext(steps: Step[], state: ContextState | undefined): ContextState | undefined {
  const candidates = [...(state?.compactions ?? []), ...(state?.checkpoint ? [state.checkpoint] : [])];
  const valid = candidates.filter((c) => validFor(steps, c))
    .filter((c, i, all) => all.findIndex((o) => o.throughStep === c.throughStep && o.prefixDigest === c.prefixDigest) === i)
    .sort((a, b) => a.throughStep - b.throughStep);
  if (!valid.length) return undefined;
  const compactions = valid.filter((c) => state?.compactions?.includes(c));
  return {
    checkpoint: valid[valid.length - 1],
    ...(compactions.length ? { compactions } : {}),
    ...(state?.promptTokenRatio !== undefined ? { promptTokenRatio: state.promptTokenRatio } : {}),
  };
}
