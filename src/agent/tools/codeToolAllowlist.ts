/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

/** `*` matches any run of characters; everything else is literal. */
export function matchesToolPattern(pattern: string, name: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  return new RegExp(`^${p.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);
}

/** MCP tool names enabled for RunMcpCode. An empty or missing allowlist enables none. */
export function allowedCodeTools(patterns: readonly string[] | undefined, names: readonly string[]): string[] {
  if (!patterns?.length) return [];
  return names.filter(name => name.startsWith("mcp__") && patterns.some(pattern => matchesToolPattern(pattern, name)));
}
