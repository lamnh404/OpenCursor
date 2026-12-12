/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { describe, expect, it } from "vitest";
import { MAX_COMPACTION_SNAPSHOTS, restoreContext, saveContext, truncateContext, type ContextState } from "./contextState";
import type { Step } from "./types";

describe("saved working context", () => {
  const user = (text: string): Step => ({ kind: "user", text });
  const summary: Step = { kind: "user", synthetic: true, text: "Earlier decisions" };

  it("restores a serialized summary plus new work while preserving raw history", () => {
    const history = [user("Original request"), user("Detailed context"), user("Current request")];
    const original = structuredClone(history);
    const state: ContextState = {};
    saveContext(history, [summary, history[0], history[2]], state);
    history.push(user("New work"));
    const reloaded = JSON.parse(JSON.stringify(state)) as ContextState;
    expect(restoreContext(history, reloaded)).toEqual([summary, original[0], original[2], user("New work")]);
    expect(history.slice(0, 3)).toEqual(original);
  });

  it("discards checkpoints when covered history was edited or truncated", () => {
    for (const alter of [(history: Step[]) => history.pop(), (history: Step[]) => { history[0] = user("Edited request"); }]) {
      const history = [user("Original request"), user("Context")];
      const state: ContextState = {};
      saveContext(history, [summary], state);
      alter(history);
      expect(restoreContext(history, state)).toEqual(history);
      expect(state.checkpoint).toBeUndefined();
    }
  });

  it("forgets per-account cache points when the prefix changes", () => {
    const point = { at: 1, ttlMs: 3_600_000, steps: 2, tokens: 150_000 };
    const history = [user("Original request"), user("Context")];
    const compacted: ContextState = { accountCache: { a: point } };
    saveContext(history, [summary], compacted);
    expect(compacted.accountCache).toEqual({ a: point });
    saveContext(history, [summary], compacted, true);
    expect(compacted.accountCache).toBeUndefined();

    const edited: ContextState = {};
    saveContext(history, [summary], edited);
    edited.accountCache = { a: point };
    history[0] = user("Edited request");
    restoreContext(history, edited);
    expect(edited.accountCache).toBeUndefined();
  });

  it("replaces old snapshots without duplicating their tail", () => {
    const history = [user("Original request")];
    const state: ContextState = {};
    saveContext(history, [summary], state);
    history.push(user("More work"));
    const newer: Step = { ...summary, text: "Merged decisions" };
    saveContext(history, [newer, history[1]], state);
    expect(restoreContext(history, state)).toEqual([newer, history[1]]);
    expect(JSON.stringify(state)).not.toContain("Earlier decisions");
  });

  describe("cutting the transcript back (edit, resend, revert)", () => {
    const summaryOf = (text: string): Step => ({ kind: "user", synthetic: true, text });
    // Two compactions: after step 2 and after step 4; then two more steps.
    const build = () => {
      const history = [user("r1"), user("a1"), user("r2"), user("a2")];
      const state: ContextState = {};
      saveContext(history.slice(0, 2), [summaryOf("S1"), history[1]], state, true);
      saveContext(history.slice(0, 4), [summaryOf("S2"), history[3]], state, true);
      history.push(user("r3"), user("a3"));
      return { history, state };
    };

    it("keeps the newest compaction before the cut and sends only the messages after it", () => {
      const { history, state } = build();
      const kept = history.slice(0, 3);
      const next = truncateContext(kept, structuredClone(state));
      expect(restoreContext(kept, next)).toEqual([summaryOf("S1"), history[1], history[2]]);
      expect(next?.compactions).toHaveLength(1);
    });

    it("uses the latest compaction when the cut is after it", () => {
      const { history, state } = build();
      const kept = history.slice(0, 5);
      expect(restoreContext(kept, truncateContext(kept, structuredClone(state)))).toEqual([summaryOf("S2"), history[3], history[4]]);
    });

    it("drops every compaction when the cut is before the first one", () => {
      const { history, state } = build();
      expect(truncateContext(history.slice(0, 1), structuredClone(state))).toBeUndefined();
    });

    it("drops state tied to the discarded tail", () => {
      const { history, state } = build();
      state.todos = [{ id: "1", content: "x", status: "pending" }];
      state.lastPromptAt = 5;
      state.agents = [];
      const next = truncateContext(history.slice(0, 5), state)!;
      expect(next.todos).toBeUndefined();
      expect(next.lastPromptAt).toBeUndefined();
      expect(next.agents).toBeUndefined();
    });

    it("falls back to an earlier compaction when the working checkpoint no longer matches", () => {
      const { history, state } = build();
      history[3] = user("edited a2");
      expect(restoreContext(history, state)).toEqual([summaryOf("S1"), history[1], ...history.slice(2)]);
      expect(state.checkpoint?.throughStep).toBe(2);
    });

    it("bounds how many compactions are kept", () => {
      const history: Step[] = [];
      const state: ContextState = {};
      for (let i = 0; i < MAX_COMPACTION_SNAPSHOTS + 3; i++) {
        history.push(user(`s${i}`));
        saveContext(history, [summaryOf(`S${i}`)], state, true);
      }
      expect(state.compactions).toHaveLength(MAX_COMPACTION_SNAPSHOTS);
    });
  });

  it("extends the checkpoint digest across appends and recomputes it after a replaced step", () => {
    const history = [user("Original request")];
    const state: ContextState = {};
    for (let i = 0; i < 5; i++) {
      history.push(user(`Step ${i}`));
      saveContext(history, [summary], state);
      // A serialized copy (fresh objects, no cache) must accept the incremental digest.
      expect(restoreContext(structuredClone(history), structuredClone(state))).toEqual([summary]);
    }
    history[1] = user("Edited step");
    saveContext(history, [summary], state);
    expect(restoreContext(structuredClone(history), structuredClone(state))).toEqual([summary]);
    history.splice(1, 1);
    saveContext(history, [summary], state);
    expect(restoreContext(structuredClone(history), structuredClone(state))).toEqual([summary]);
    const stale = structuredClone(state);
    history.push(user("Later"));
    history[0] = user("Changed origin");
    expect(restoreContext(history, stale)).toEqual(history);
  });
});
