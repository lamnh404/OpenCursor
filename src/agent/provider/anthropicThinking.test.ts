/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { describe, expect, it } from "vitest";
import { toAnthropic } from "./anthropicMessages";
import { AnthropicThinkingCollector } from "./anthropicThinking";
import { buildMessages } from "../messages";
import type { AnthropicThinking, Step, WireMessage } from "../types";

const replay = { identity: "claude-code:acct", model: "claude-opus-5-5", tools: [{ name: "Read" }] };

function stream(collector: AnthropicThinkingCollector, events: unknown[]) {
  for (const event of events) collector.observe(event);
}

const responseEvents = [
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Read a " } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "first." } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG" } },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Reading" } },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "c1", name: "Read", input: {} } },
];

/** One request/response round, as the loop runs it. */
function round(history: Step[], events = responseEvents, stop = "tool_use", opts = replay) {
  const request = toAnthropic(buildMessages("System", history), { thinkingReplay: opts });
  const collector = new AnthropicThinkingCollector();
  stream(collector, events);
  return { request, thinking: collector.finish(stop, opts, request.thinkingPrefix) };
}

describe("signed Anthropic thinking", () => {
  it("collects thinking, signature and block order from a completed response", () => {
    const { thinking } = round([{ kind: "user", text: "Go" }]);
    expect(thinking).toMatchObject({
      identity: "claude-code:acct", model: "claude-opus-5-5",
      content: [{ type: "thinking", thinking: "Read a first.", signature: "SIG" }, { type: "text", text: "Reading" }, { type: "tool_use", id: "c1" }],
    });
    expect(thinking!.prefix).toMatch(/^[a-f0-9]{64}$/);
  });

  it("never keeps thinking from a response cut off by max_tokens, refused, or failed schema enforcement", () => {
    expect(round([{ kind: "user", text: "Go" }], responseEvents, "max_tokens").thinking).toBeUndefined();
    expect(round([{ kind: "user", text: "Go" }], responseEvents, "refusal").thinking).toBeUndefined();
    expect(round([{ kind: "user", text: "Go" }], responseEvents, "schema_enforcement_failed").thinking).toBeUndefined();
    const unsigned = responseEvents.filter((e: any) => e.delta?.type !== "signature_delta");
    expect(round([{ kind: "user", text: "Go" }], unsigned).thinking).toBeUndefined();
  });

  it("replays the original blocks verbatim on the next request, then keeps the prefix stable", () => {
    const history: Step[] = [{ kind: "user", text: "Go" }];
    const first = round(history);
    history.push({ kind: "assistant", text: "Reading", calls: [{ id: "c1", name: "Read", arguments: '{"path":"a.ts"}' }], anthropicThinking: first.thinking },
      { kind: "tool-result", callId: "c1", name: "Read", status: "completed", output: "file" });
    const second = toAnthropic(buildMessages("System", history), { thinkingReplay: replay });
    expect(second.messages[1]).toEqual({ role: "assistant", content: [
      { type: "thinking", thinking: "Read a first.", signature: "SIG" },
      { type: "text", text: "Reading" },
      { type: "tool_use", id: "c1", name: "Read", input: { path: "a.ts" } },
    ] });
    history.push({ kind: "assistant", text: "Done", calls: [] }, { kind: "user", text: "Next" });
    const third = toAnthropic(buildMessages("System", history), { thinkingReplay: replay });
    const strip = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => k === "cache_control" ? undefined : x));
    expect(strip(third.messages.slice(0, 3))).toEqual(strip(second.messages.slice(0, 3)));
  });

  it("omits thinking when anything before it changed, or for another account, model or tool list", () => {
    const history: Step[] = [{ kind: "user", text: "Go" }];
    const { thinking } = round(history);
    const after = (h: Step[], o = replay, system = "System") => {
      const msgs = buildMessages(system, [...h, { kind: "assistant", text: "Reading", calls: [{ id: "c1", name: "Read", arguments: "{}" }], anthropicThinking: thinking },
        { kind: "tool-result", callId: "c1", name: "Read", status: "completed", output: "file" }]);
      const assistant = toAnthropic(msgs, { thinkingReplay: o }).messages.find((m) => m.role === "assistant")!;
      return Array.isArray(assistant.content) ? assistant.content.map((b) => b.type) : [];
    };
    expect(after(history)).toEqual(["thinking", "text", "tool_use"]);
    expect(after([{ kind: "user", text: "Go (edited)" }])).toEqual(["text", "tool_use"]);
    expect(after(history, replay, "Different system")).toEqual(["text", "tool_use"]);
    expect(after(history, { ...replay, identity: "claude-code:other" })).toEqual(["text", "tool_use"]);
    expect(after(history, { ...replay, model: "claude-sonnet-5-5" })).toEqual(["text", "tool_use"]);
    expect(after(history, { ...replay, tools: [{ name: "Read" }, { name: "Write" }] })).toEqual(["text", "tool_use"]);
  });

  it("omits thinking when the visible text or tool calls no longer match what was signed", () => {
    const thinking: AnthropicThinking = { identity: replay.identity, model: replay.model, prefix: "x",
      content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "text", text: "Reading" }, { type: "tool_use", id: "c1" }] };
    const wire = (message: Extract<WireMessage, { role: "assistant" }>) => toAnthropic([{ role: "user", content: "Go" }, message], { thinkingReplay: replay }).messages[1].content;
    const call = { id: "c1", type: "function" as const, function: { name: "Read", arguments: "{}" } };
    expect(JSON.stringify(wire({ role: "assistant", content: "Edited", tool_calls: [call], anthropicThinking: thinking }))).not.toContain("thinking");
    expect(JSON.stringify(wire({ role: "assistant", content: "Reading", tool_calls: [], anthropicThinking: thinking }))).not.toContain("thinking");
  });

  it("does not send thinking without a replay identity (other Anthropic-format providers)", () => {
    const { thinking } = round([{ kind: "user", text: "Go" }]);
    const msgs = buildMessages("System", [{ kind: "user", text: "Go" }, { kind: "assistant", text: "Reading", calls: [{ id: "c1", name: "Read", arguments: "{}" }], anthropicThinking: thinking },
      { kind: "tool-result", callId: "c1", name: "Read", status: "completed", output: "file" }]);
    expect(JSON.stringify(toAnthropic(msgs).messages)).not.toContain("SIG");
  });
});
