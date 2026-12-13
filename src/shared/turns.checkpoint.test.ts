/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { describe, expect, it } from "vitest";
import { applyEvent, dropOpenCheckpoints, forceSettleOpenWork, type AssistantTurn, type Turn } from "./turns";

const running = { type: "checkpoint", status: "running", reason: "idle" } as const;
const checkpoints = (turns: Turn[]) => turns.flatMap(turn => turn.role === "assistant" ? turn.blocks.filter(block => block.kind === "checkpoint") : []);

describe("checkpoint blocks", () => {
  it("adds a running checkpoint block and replaces it when it finishes", () => {
    let turns = applyEvent([], running);
    expect(checkpoints(turns)).toEqual([{ kind: "checkpoint", status: "running", reason: "idle" }]);
    turns = applyEvent(turns, { type: "checkpoint", status: "done", reason: "idle", path: "/w/.opencursor/checkpoints/c/x.md", at: 5 });
    expect(checkpoints(turns)).toEqual([{ kind: "checkpoint", status: "done", reason: "idle", path: "/w/.opencursor/checkpoints/c/x.md", at: 5 }]);
  });

  it("appends to a finished reply without restarting its timer", () => {
    const reply: AssistantTurn = { role: "assistant", blocks: [{ kind: "text", text: "Done." }], startedAt: 1, endedAt: 2, durationMs: 1 };
    const turns = applyEvent([{ role: "user", text: "go" }, reply], running);
    expect(turns).toHaveLength(2);
    expect(turns[1]).toMatchObject({ startedAt: 1, endedAt: 2, durationMs: 1 });
    expect((turns[1] as AssistantTurn).blocks.map(block => block.kind)).toEqual(["text", "checkpoint"]);
    expect(reply.blocks).toHaveLength(1);
  });

  it("does not start a timer when it has to open a turn", () => {
    const turns = applyEvent([{ role: "user", text: "go" }], running);
    expect((turns[1] as AssistantTurn).startedAt).toBeUndefined();
  });

  it("removes the running block on aborted", () => {
    const turns = applyEvent(applyEvent([], running), { type: "checkpoint", status: "aborted", reason: "idle" });
    expect(checkpoints(turns)).toEqual([]);
  });

  it("keeps a failed block with its error", () => {
    const turns = applyEvent(applyEvent([], running), { type: "checkpoint", status: "failed", reason: "idle", error: "HTTP 429" });
    expect(checkpoints(turns)).toEqual([{ kind: "checkpoint", status: "failed", reason: "idle", error: "HTTP 429" }]);
  });

  it("keeps earlier finished boxes when another checkpoint is written", () => {
    let turns = applyEvent(applyEvent([], running), { type: "checkpoint", status: "done", reason: "idle", path: "/c/1.md", at: 1 });
    turns = applyEvent(applyEvent(turns, { ...running, reason: "manual" }), { type: "checkpoint", status: "done", reason: "manual", path: "/c/2.md", at: 2 });
    expect(checkpoints(turns).map(block => block.kind === "checkpoint" && block.path)).toEqual(["/c/1.md", "/c/2.md"]);
  });

  it("ignores checkpoint events inside a subagent stream", () => {
    let turns: Turn[] = [{ role: "user", text: "go" }];
    turns = applyEvent(turns, { type: "tool-call-started", callId: "task", name: "Task", input: {} });
    turns = applyEvent(turns, { type: "subagent-event", callId: "task", event: running });
    const tool = (turns[1] as AssistantTurn).blocks[0];
    expect(tool.kind === "tool" && (tool.subBlocks ?? [])).toEqual([]);
    expect(checkpoints(turns)).toEqual([]);
  });

  it("drops a running checkpoint when open work is force-settled", () => {
    const done = { type: "checkpoint", status: "done", reason: "idle", path: "/c/1.md", at: 1 } as const;
    const turns = applyEvent(applyEvent(applyEvent([], running), done), { ...running, reason: "manual" });
    expect(checkpoints(forceSettleOpenWork(turns, "cancelled"))).toEqual([{ kind: "checkpoint", status: "done", reason: "idle", path: "/c/1.md", at: 1 }]);
    expect(checkpoints(dropOpenCheckpoints(turns))).toHaveLength(1);
    const settled = applyEvent([], done);
    expect(dropOpenCheckpoints(settled)).toBe(settled);
  });
});

describe("resumed subagent cards", () => {
  const taskCard = (turns: Turn[]) => {
    const block = (turns[1] as AssistantTurn).blocks[0];
    if (block.kind !== "tool") throw new Error("no task card");
    return block;
  };
  const opened = () => applyEvent([{ role: "user", text: "go" }], { type: "tool-call-started", callId: "resume-1", name: "Task", input: { prompt: "Quota reset. Continue.", resume: "home-04" } });

  it("shows the collaborator's past work under its original task, then a divider with the resume message", () => {
    const turns = applyEvent(opened(), { type: "subagent-event", callId: "resume-1", event: {
      type: "subagent-resumed", agentId: "home-04", at: 50, prompt: "Quota reset. Continue.",
      history: [
        { kind: "user", text: "Remake 04.png" },
        { kind: "assistant", text: "Painting the walls.", thinking: "walls first", calls: [{ id: "r1", name: "Read", arguments: "{\"path\":\"04.png\"}" }, { id: "r2", name: "Shell", arguments: "{\"command\":\"make\"}" }] },
        { kind: "tool-result", callId: "r1", name: "Read", output: "image", status: "completed" },
        { kind: "user", text: "Parent note", synthetic: true },
      ],
    } });
    const card = taskCard(turns);
    expect(card).toMatchObject({ agentId: "home-04", firstPrompt: "Remake 04.png" });
    expect(card.subBlocks!.map(block => block.kind)).toEqual(["thinking", "text", "tool", "tool", "resume"]);
    expect(card.subBlocks![2]).toMatchObject({ callId: "r1", status: "completed", result: "image", input: { path: "04.png" } });
    expect(card.subBlocks![3]).toMatchObject({ callId: "r2", status: "error", result: "(interrupted)" });
    expect(card.subBlocks![card.subBlocks!.length - 1]).toEqual({ kind: "resume", at: 50, prompt: "Quota reset. Continue." });

    const live = applyEvent(turns, { type: "subagent-event", callId: "resume-1", event: { type: "text-delta", text: "Furniture now." } });
    expect(taskCard(live).subBlocks!.slice(-2)).toEqual([{ kind: "resume", at: 50, prompt: "Quota reset. Continue." }, { kind: "text", text: "Furniture now." }]);
  });

  it("marks earlier resumes and a checkpoint start inside the past work", () => {
    const turns = applyEvent(opened(), { type: "subagent-event", callId: "resume-1", event: {
      type: "subagent-resumed", agentId: "home-04", at: 50, prompt: "Again.", checkpoint: "/c/agent-home-04.md",
      history: [
        { kind: "user", text: "Your task:\nRemake 04.png\n\nYou were paused and your earlier work is summarized in this checkpoint (/c/old.md). Continue from it." },
        { kind: "assistant", text: "Walls done.", calls: [] },
        { kind: "user", text: "Continue with furniture." },
      ],
    } });
    const card = taskCard(turns);
    expect(card.firstPrompt).toBe("Remake 04.png");
    expect(card.subBlocks).toEqual([
      { kind: "resume", at: 0, checkpoint: "/c/old.md" },
      { kind: "text", text: "Walls done." },
      { kind: "resume", at: 0, prompt: "Continue with furniture." },
      { kind: "resume", at: 50, prompt: "Again.", checkpoint: "/c/agent-home-04.md" },
    ]);
  });
});
