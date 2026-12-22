/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { anthropicModelInfo, clearAnthropicModels, contextLabel, newAnthropicReleases, parseAnthropicModel, planAutoEnable, recordAnthropicModels } from "./anthropicModels";
import { applyAnthropicReasoning } from "../agent/provider/anthropicReasoning";

vi.mock("vscode", () => ({ EventEmitter: class { event = () => ({ dispose() {} }); fire() {} } }));

const yes = { supported: true }, no = { supported: false };
/** A /v1/models entry shaped like https://platform.claude.com/docs/en/api/models/list */
function apiModel(id: string, opts: { created: string; line?: string; disabled?: boolean; betweenTools?: boolean; enabled?: boolean; thinking?: boolean; effort?: string[]; lifecycle?: string; name?: string } ) {
  const effort = opts.effort ?? ["low", "medium", "high", "xhigh", "max"];
  return {
    id, type: "model", display_name: opts.name ?? id, created_at: opts.created, lifecycle: opts.lifecycle ?? "active", line: opts.line ?? null,
    max_input_tokens: 1_000_000, max_tokens: 128_000,
    capabilities: {
      thinking: { supported: opts.thinking ?? true, types: { adaptive: yes, enabled: opts.enabled ? yes : no, disabled: opts.disabled ? yes : no, between_tools: opts.betweenTools ? yes : no } },
      effort: { supported: effort.length > 0, ...Object.fromEntries(["low", "medium", "high", "xhigh", "max"].map((l) => [l, effort.includes(l) ? yes : no])) },
    },
  };
}

afterEach(() => clearAnthropicModels());

describe("Models API capability parsing", () => {
  it("reads thinking types, effort levels and limits", () => {
    const info = parseAnthropicModel(apiModel("claude-opus-5-7", { created: "2027-03-01T00:00:00Z", line: "opus", effort: ["low", "medium", "high"] }))!;
    expect(info).toMatchObject({ id: "claude-opus-5-7", line: "opus", maxInputTokens: 1_000_000, maxOutputTokens: 128_000, effort: ["low", "medium", "high"] });
    expect(info.thinking).toEqual({ supported: true, adaptive: true, enabled: false, disabled: false, betweenTools: false });
  });

  it("treats a model without thinking as accepting disabled and ignores epoch dates", () => {
    const info = parseAnthropicModel(apiModel("claude-x", { created: "1970-01-01T00:00:00Z", thinking: false }))!;
    expect(info.thinking?.disabled).toBe(true);
    expect(info.createdAt).toBe(0);
  });

  it("ignores malformed entries and resolves gateway prefixes", () => {
    expect(recordAnthropicModels([null, { id: "" }, apiModel("claude-opus-5-7", { created: "2027-03-01T00:00:00Z" })])).toHaveLength(1);
    expect(anthropicModelInfo("anthropic/claude-opus-5-7")?.id).toBe("claude-opus-5-7");
    expect(recordAnthropicModels(undefined)).toEqual([]);
  });

  it("formats context labels like the catalog", () => {
    expect(contextLabel(1_000_000)).toBe("1m");
    expect(contextLabel(200_000)).toBe("200k");
  });
});

describe("new release detection", () => {
  const catalog = [
    apiModel("claude-opus-5-6", { created: "2026-12-21T00:00:00Z", line: "opus" }),
    apiModel("claude-sonnet-5-6", { created: "2026-12-21T00:00:00Z", line: "sonnet" }),
    apiModel("claude-opus-4-1", { created: "2025-08-05T00:00:00Z", line: "opus" }),
  ].map((m) => parseAnthropicModel(m)!);
  const known = new Set(["claude-opus-5-6", "claude-sonnet-5-6"]);

  it("reports only models newer than every known model of their line", () => {
    const next = parseAnthropicModel(apiModel("claude-opus-5-7", { created: "2027-03-01T00:00:00Z", line: "opus" }))!;
    expect(newAnthropicReleases([...catalog, next], known)).toEqual(["claude-opus-5-7"]);
  });

  it("never reports older uncatalogued, deprecated or undated models", () => {
    const deprecated = parseAnthropicModel(apiModel("claude-opus-9", { created: "2027-03-01T00:00:00Z", line: "opus", lifecycle: "deprecated" }))!;
    const undated = parseAnthropicModel(apiModel("claude-opus-x", { created: "1970-01-01T00:00:00Z", line: "opus" }))!;
    expect(newAnthropicReleases([...catalog, deprecated, undated], known)).toEqual([]);
  });

  it("compares a new line against the newest known model", () => {
    const fresh = parseAnthropicModel(apiModel("claude-verse-1", { created: "2027-01-01T00:00:00Z", line: "verse" }))!;
    const old = parseAnthropicModel(apiModel("claude-verse-0", { created: "2026-01-01T00:00:00Z", line: "verse" }))!;
    expect(newAnthropicReleases([...catalog, fresh, old], known)).toEqual(["claude-verse-1"]);
  });

  it("reports nothing before any known model has been seen", () => {
    expect(newAnthropicReleases(catalog, new Set())).toEqual([]);
  });
});

describe("auto-enable plan", () => {
  it("enables a release once and keeps user opt-outs", () => {
    const plan = planAutoEnable({ enabledModels: ["a"], disabledModels: ["off"], autoEnabledModels: ["seen"] }, ["new", "off", "seen", "a"]);
    expect(plan).toEqual({ enabledModels: ["a", "new"], autoEnabledModels: ["seen", "new"], added: ["new"] });
    expect(planAutoEnable({ enabledModels: [], disabledModels: [], autoEnabledModels: ["new"] }, ["new"])).toBeUndefined();
  });
});

describe("request rules for uncatalogued models", () => {
  const configure = (model: string, params: Parameters<typeof applyAnthropicReasoning>[3]) => {
    const body: Record<string, unknown> = { max_tokens: 8192 };
    applyAnthropicReasoning(body, model, 8192, params);
    return body;
  };

  it("never sends disabled thinking when the API says it is a 400", () => {
    recordAnthropicModels([apiModel("claude-opus-6", { created: "2027-06-01T00:00:00Z", line: "opus" })]);
    expect(configure("claude-opus-6", { thinking: "disabled", reasoningEffort: "max" })).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "max" } });
  });

  it("uses between_tools when that is the model's off switch", () => {
    recordAnthropicModels([apiModel("claude-sonnet-6", { created: "2027-06-01T00:00:00Z", line: "sonnet", betweenTools: true })]);
    expect(configure("claude-sonnet-6", { thinking: "disabled", reasoningEffort: "max" })).toMatchObject({ thinking: { type: "between_tools" }, output_config: { effort: "high" } });
  });

  it("steps effort down to an advertised level", () => {
    recordAnthropicModels([apiModel("claude-haiku-6", { created: "2027-06-01T00:00:00Z", effort: ["low", "medium", "high"] })]);
    expect(configure("claude-haiku-6", { reasoningEffort: "max" }).output_config).toEqual({ effort: "high" });
    recordAnthropicModels([apiModel("claude-tiny", { created: "2027-06-01T00:00:00Z", effort: [] })]);
    expect(configure("claude-tiny", { reasoningEffort: "high" })).not.toHaveProperty("output_config");
  });

  it("sends no thinking field for a model without thinking", () => {
    recordAnthropicModels([apiModel("claude-plain", { created: "2027-06-01T00:00:00Z", thinking: false, effort: [] })]);
    expect(configure("claude-plain", { thinking: "adaptive" })).not.toHaveProperty("thinking");
  });

  it("keeps the regex floor when the API disagrees with a verified rule", () => {
    recordAnthropicModels([apiModel("claude-opus-5-5", { created: "2026-09-21T00:00:00Z", line: "opus", disabled: true, enabled: true })]);
    const body = configure("claude-opus-5-5", { thinking: "enabled" });
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
  });
});
