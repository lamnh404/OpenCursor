/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { describe, expect, it } from "vitest";
import { splitWork, hasLiveWork } from "./workPresentation";
import type { AssistantTurn, ToolBlock } from "./types";

const tool: ToolBlock = { kind: "tool", callId: "test", name: "Shell", input: {}, status: "completed" };
describe("work and conclusion presentation", () => {
  it("keeps the final response outside work and preserves its preceding commentary", () => {
    const turn: AssistantTurn = { role: "assistant", blocks: [{ kind: "text", text: "I will inspect this." }, tool, { kind: "text", text: "Checking results.\n\nThe fix is ready." }], finalText: "The fix is ready." };
    const { activity, conclusion } = splitWork(turn, false);
    expect(activity).toEqual([turn.blocks[0], tool, { kind: "text", text: "Checking results." }]);
    expect(conclusion).toEqual([{ kind: "text", text: "The fix is ready." }]);
    expect(splitWork(turn, true)).toEqual({ activity: turn.blocks, conclusion: [] });
  });
  it("shows the whole answer in legacy text-only chats", () => {
    const turn: AssistantTurn = { role: "assistant", blocks: [{ kind: "text", text: "Hello!" }] };
    expect(splitWork(turn, false)).toEqual({ activity: [], conclusion: turn.blocks });
  });
  it("shows a concluding notice delivered only in the run result", () => {
    const turn: AssistantTurn = { role: "assistant", blocks: [tool], finalText: "Paused at the token budget. Completed work is retained." };
    expect(splitWork(turn, false)).toEqual({ activity: [tool], conclusion: [{ kind: "text", text: turn.finalText }] });
  });
  it("keeps errors and recovery controls available after collapsing", () => {
    const turn: AssistantTurn = { role: "assistant", blocks: [tool, { kind: "max-steps", steps: 10 }, { kind: "error", message: "Request failed" }] };
    expect(splitWork(turn, false)).toEqual({ activity: [tool], conclusion: turn.blocks.slice(1) });
  });
  it("does not treat progress before the last tool as a final response", () => {
    const turn: AssistantTurn = { role: "assistant", blocks: [{ kind: "text", text: "I will change the file." }, tool] };
    expect(splitWork(turn, false)).toEqual({ activity: turn.blocks, conclusion: [] });
  });
  it("moves only checkpoint failures that no later checkpoint resolved", () => {
    const failed = (reason: "quota-guard" | "account-switch") => ({ kind: "checkpoint" as const, status: "failed" as const, reason, error: "fetch failed" });
    const early = failed("quota-guard"), later = failed("account-switch");
    const idle = { kind: "checkpoint" as const, status: "done" as const, reason: "idle" as const, path: "/c/x.md", at: 1 };
    const reply = { kind: "text" as const, text: "All done." };

    // Failures followed by a written checkpoint stay in the history where they happened.
    const recovered: AssistantTurn = { role: "assistant", blocks: [tool, early, tool, later, tool, reply, idle] };
    expect(splitWork(recovered, false)).toEqual({ activity: [tool, early, tool, later, tool], conclusion: [reply, idle] });

    // Without a later written checkpoint every failure is still unresolved and stays at the end.
    const missing: AssistantTurn = { role: "assistant", blocks: [tool, early, tool, later, tool, reply] };
    expect(splitWork(missing, false)).toEqual({ activity: [tool, tool, tool], conclusion: [early, later, reply] });

    // Only failures after the last written checkpoint are unresolved.
    const partly: AssistantTurn = { role: "assistant", blocks: [tool, early, idle, tool, later, tool, reply] };
    expect(splitWork(partly, false)).toEqual({ activity: [tool, early, idle, tool, tool], conclusion: [later, reply] });

    // A failure that ended the turn keeps its place after the reply.
    const ended: AssistantTurn = { role: "assistant", blocks: [tool, reply, later] };
    expect(splitWork(ended, false)).toEqual({ activity: [tool], conclusion: [reply, later] });
  });
  it("keeps live tools from previous steering segments open", () => {
    expect(hasLiveWork([{ ...tool, subStatus: "running" }])).toBe(true);
    expect(hasLiveWork([tool])).toBe(false);
  });
});
