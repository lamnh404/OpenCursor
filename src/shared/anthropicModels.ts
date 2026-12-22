/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

// Capabilities advertised by Anthropic's Models API (GET /v1/models). They let a
// model released after this build get correct request rules and picker options
// without a catalog update. Curated catalog entries still take precedence.
// https://platform.claude.com/docs/en/api/models/list

export const ANTHROPIC_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface AnthropicModelInfo {
  id: string;
  displayName?: string;
  /** Release time in ms; 0 when the API reports an unknown (epoch) date. */
  createdAt: number;
  lifecycle?: "active" | "deprecated" | "retired";
  line?: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  /** Absent when the API returned no capabilities object. */
  thinking?: { supported: boolean; adaptive: boolean; enabled: boolean; disabled: boolean; betweenTools: boolean };
  /** Supported effort levels; empty when the model has no effort parameter. */
  effort?: string[];
}

const supported = (v: unknown): boolean => !!v && typeof v === "object" && (v as { supported?: unknown }).supported === true;
const positive = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

export function parseAnthropicModel(raw: unknown): AnthropicModelInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const m = raw as Record<string, any>;
  if (typeof m.id !== "string" || !m.id) return undefined;
  const created = typeof m.created_at === "string" ? Date.parse(m.created_at) : NaN;
  const info: AnthropicModelInfo = {
    id: m.id,
    displayName: typeof m.display_name === "string" && m.display_name ? m.display_name : undefined,
    createdAt: Number.isFinite(created) && created > 0 ? created : 0,
    lifecycle: m.lifecycle === "active" || m.lifecycle === "deprecated" || m.lifecycle === "retired" ? m.lifecycle : undefined,
    line: typeof m.line === "string" && m.line ? m.line : undefined,
    maxInputTokens: positive(m.max_input_tokens),
    maxOutputTokens: positive(m.max_tokens),
  };
  const caps = m.capabilities;
  if (caps && typeof caps === "object") {
    const t = caps.thinking, types = t?.types ?? {};
    info.thinking = {
      supported: supported(t),
      adaptive: supported(types.adaptive),
      enabled: supported(types.enabled),
      // The API reports disabled=true for models without thinking.
      disabled: supported(types.disabled) || !supported(t),
      betweenTools: supported(types.between_tools),
    };
    info.effort = supported(caps.effort) ? ANTHROPIC_EFFORT_LEVELS.filter((level) => supported(caps.effort[level])) : [];
  }
  return info;
}

const registry = new Map<string, AnthropicModelInfo>();

/** Store a /v1/models `data` array. Returns the parsed entries. */
export function recordAnthropicModels(data: unknown): AnthropicModelInfo[] {
  if (!Array.isArray(data)) return [];
  const parsed = data.map(parseAnthropicModel).filter((m): m is AnthropicModelInfo => !!m);
  for (const info of parsed) registry.set(info.id, info);
  return parsed;
}

/** Advertised capabilities for a model id (gateway prefixes like "anthropic/" are ignored). */
export function anthropicModelInfo(modelId: string): AnthropicModelInfo | undefined {
  return registry.get(modelId) ?? registry.get(modelId.slice(modelId.lastIndexOf("/") + 1));
}

export function allAnthropicModelInfo(): AnthropicModelInfo[] {
  return [...registry.values()];
}

/** Test hook. */
export function clearAnthropicModels(): void {
  registry.clear();
}

/**
 * Active models released after every known model of the same line (or after
 * every known model when the line is new). Older uncatalogued models and
 * snapshots with unknown release dates are never reported.
 */
export function newAnthropicReleases(infos: AnthropicModelInfo[], knownIds: ReadonlySet<string>): string[] {
  const known = infos.filter((m) => knownIds.has(m.id) && m.createdAt > 0);
  if (!known.length) return [];
  const newestOverall = Math.max(...known.map((m) => m.createdAt));
  const newestByLine = new Map<string, number>();
  for (const m of known) if (m.line) newestByLine.set(m.line, Math.max(newestByLine.get(m.line) ?? 0, m.createdAt));
  return infos
    .filter((m) => !knownIds.has(m.id) && m.lifecycle !== "deprecated" && m.lifecycle !== "retired" && m.createdAt > 0)
    .filter((m) => m.createdAt > ((m.line && newestByLine.get(m.line)) || newestOverall))
    .map((m) => m.id);
}

/**
 * Settings patch that turns newly released models on exactly once. A model the
 * user has disabled, or that was auto-enabled before, is left alone.
 */
export function planAutoEnable(
  config: { enabledModels: string[]; disabledModels: string[]; autoEnabledModels?: string[] },
  releases: string[],
): { enabledModels: string[]; autoEnabledModels: string[]; added: string[] } | undefined {
  const done = new Set(config.autoEnabledModels ?? []);
  const disabled = new Set(config.disabledModels);
  const enabled = new Set(config.enabledModels);
  const added = releases.filter((id) => !done.has(id) && !disabled.has(id) && !enabled.has(id));
  if (!added.length) return undefined;
  return { enabledModels: [...config.enabledModels, ...added], autoEnabledModels: [...done, ...added], added };
}

/** "1m" / "200k" labels in the style of the catalog's context options. */
export function contextLabel(tokens: number): string {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}m`;
  return `${Math.floor(tokens / 1000)}k`;
}
