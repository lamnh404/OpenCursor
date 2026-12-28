/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

/**
 * Built-in hard timeout per tool (ms), used by the agent and shown in settings.
 * Outer safety net: slightly above each tool's own cap so the tool can
 * clean up (kill process / mark done) before the loop aborts it.
 */
export const TOOL_TIMEOUT_MS: Record<string, number> = {
  Shell: 120_000,
  AwaitShell: 300_000,
  Grep: 120_000,
  Rg: 120_000,
  Wait: 130_000,
  Glob: 120_000,
  FileSearch: 120_000,
  SemanticSearch: 300_000,
  SearchDocs: 300_000,
  ListDir: 60_000,
  Read: 300_000,
  ReadLints: 300_000,
  WebSearch: 300_000,
  WebFetch: 300_000,
  StrReplace: 300_000,
  Write: 300_000,
  Delete: 60_000,
  EditNotebook: 300_000,
  CallMcpTool: 180_000,
  // Above the sandbox's own 120 s limit so it can report a clean timeout.
  RunMcpCode: 150_000,
  FetchMcpResource: 120_000,
  ListMcpResources: 120_000,
  TodoWrite: 120_000,
  TodoRead: 120_000,
  WritePlan: 300_000,
  SwitchMode: 60_000,
};

/** Built-in defaults in seconds (for settings UI). */
export const DEFAULT_TOOL_TIMEOUTS_SEC: Record<string, number> = Object.fromEntries(
  Object.entries(TOOL_TIMEOUT_MS).map(([k, v]) => [k, Math.round(v / 1000)]),
);
