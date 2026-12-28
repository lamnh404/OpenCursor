/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { createHash, type Hash } from "crypto";
import type { AnthropicThinking, AnthropicThinkingPart, WireMessage } from "../types";

/** Identity for a direct Anthropic API key: endpoint plus a key fingerprint, never the key. */
export function anthropicKeyIdentity(baseUrl: string, apiKey: string): string {
  return `${baseUrl.replace(/\/+$/, "")}#${createHash("sha256").update(apiKey).digest("hex").slice(0, 16)}`;
}

export function claudeAccountIdentity(accountId: string): string {
  return `claude-code:${accountId}`;
}

/** Where signed thinking may be replayed: the issuing credential, model and tool list. */
export interface AnthropicThinkingReplay {
  identity: string;
  model: string;
  /** The exact Anthropic `tools` array sent with the request. */
  tools?: unknown;
}

const SIGNED = new Set(["thinking", "redacted_thinking"]);

/**
 * Canonical form for prefix binding. Measured against the API: moving
 * cache_control or dropping earlier thinking blocks keeps later signatures
 * valid, while any change to text, tool calls, tool results, the system prompt
 * or the tool list invalidates them.
 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (key, item) => {
    if (key === "cache_control") return undefined;
    if (key === "content" && Array.isArray(item)) return item.filter((block) => !SIGNED.has(block?.type));
    return item;
  });
}

/** Running fingerprint of a request prefix; `digest()` does not consume it. */
export class AnthropicPrefixHasher {
  private readonly hash: Hash;

  constructor(system: unknown, tools: unknown) {
    this.hash = createHash("sha256").update(canonical({ system, tools: tools ?? null }));
  }

  update(message: unknown): void {
    this.hash.update("\n").update(canonical(message));
  }

  digest(): string {
    return this.hash.copy().digest("hex");
  }
}

/**
 * Rebuilds the content blocks of one streamed Anthropic response so signed
 * thinking can be sent back unchanged, in its original position. Replaying it
 * keeps the model's earlier reasoning across tool calls instead of having it
 * rebuild that reasoning every turn.
 */
export class AnthropicThinkingCollector {
  private readonly blocks = new Map<number, AnthropicThinkingPart>();

  observe(chunk: any): void {
    if (chunk?.type === "content_block_start") {
      const cb = chunk.content_block;
      if (cb?.type === "thinking") this.blocks.set(chunk.index, { type: "thinking", thinking: cb.thinking ?? "", signature: cb.signature ?? "" });
      else if (cb?.type === "redacted_thinking" && typeof cb.data === "string") this.blocks.set(chunk.index, { type: "redacted_thinking", data: cb.data });
      else if (cb?.type === "text") this.blocks.set(chunk.index, { type: "text", text: cb.text ?? "" });
      else if (cb?.type === "tool_use") this.blocks.set(chunk.index, { type: "tool_use", id: cb.id });
    } else if (chunk?.type === "content_block_delta") {
      const block = this.blocks.get(chunk.index);
      const d = chunk.delta;
      if (block?.type === "thinking" && d?.type === "thinking_delta") block.thinking += d.thinking ?? "";
      else if (block?.type === "thinking" && d?.type === "signature_delta") block.signature += d.signature ?? "";
      else if (block?.type === "text" && d?.type === "text_delta") block.text += d.text ?? "";
    }
  }

  /**
   * Complete, replayable state, or undefined. A response cut off by max_tokens
   * is never replayed: measured against the API, resuming from partial
   * thinking is refused as reasoning extraction.
   */
  finish(stopReason: string, replay: AnthropicThinkingReplay | undefined, prefix: string | undefined): AnthropicThinking | undefined {
    if (!replay || !prefix || stopReason === "max_tokens" || stopReason === "refusal" || stopReason === "model_context_window_exceeded" || stopReason === "schema_enforcement_failed") return undefined;
    const content = [...this.blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block)
      .filter((block) => block.type !== "text" || block.text);
    const signed = content.filter((block) => SIGNED.has(block.type));
    if (!signed.length || signed.some((block) => block.type === "thinking" && !block.signature)) return undefined;
    return { identity: replay.identity, model: replay.model, prefix, content };
  }
}

export type AnthropicReplayBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

/**
 * The original block sequence for an assistant message, or undefined when the
 * saved thinking belongs to another credential or model, or when the visible
 * text or tool calls no longer match what was signed (edited, clipped, or a
 * call dropped during context fitting). The caller still checks the prefix.
 */
export function anthropicReplayBlocks(
  message: Extract<WireMessage, { role: "assistant" }>,
  replay: AnthropicThinkingReplay | undefined,
): AnthropicReplayBlock[] | undefined {
  const saved = message.anthropicThinking;
  if (!saved || !replay || saved.identity !== replay.identity || saved.model !== replay.model) return undefined;
  const calls = message.tool_calls ?? [];
  const text = saved.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
  const ids = saved.content.flatMap((part) => part.type === "tool_use" ? [part.id] : []);
  if (text !== (message.content ?? "") || ids.length !== calls.length || ids.some((id, i) => id !== calls[i].id)) return undefined;
  return saved.content.map((part): AnthropicReplayBlock => {
    if (part.type !== "tool_use") return { ...part };
    const call = calls.find((c) => c.id === part.id)!;
    let input: unknown = {};
    try { input = JSON.parse(call.function.arguments || "{}"); } catch { /* leave as empty object */ }
    return { type: "tool_use", id: call.id, name: call.function.name, input };
  });
}
