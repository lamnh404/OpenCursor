/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

export interface LocalFileLink { path: string; startLine?: number; endLine?: number }

/**
 * Interpret a markdown href as a local file reference, or return undefined for
 * web links, anchors and anything else the webview should leave alone.
 * Accepts absolute and relative paths, `file://` URLs, Windows drive paths, and
 * line hints as `:12`, `:12:5`, `:12-20`, `#L12` or `#L12-L20`.
 */
export function parseLocalFileLink(href: string | null | undefined): LocalFileLink | undefined {
  let value = (href ?? "").trim();
  if (!value || value.startsWith("#") || /^[\\/]{2}(?!\/)/.test(value)) return undefined;
  const drive = /^[a-z]:[\\/]/i.test(value);
  if (/^file:/i.test(value)) value = value.replace(/^file:(?:\/\/(?:localhost)?)?/i, "").replace(/^\/([a-z]:)/i, "$1");
  else if (!drive && /^[a-z][a-z0-9+.-]*:/i.test(value)) return undefined;

  let startLine: number | undefined;
  let endLine: number | undefined;
  const fragment = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(value);
  if (fragment) {
    startLine = Number(fragment[1]);
    endLine = fragment[2] ? Number(fragment[2]) : undefined;
    value = value.slice(0, fragment.index);
  } else {
    value = value.replace(/#.*$/, "");
    const suffix = /:(\d+)(?:-(\d+)|:\d+)?$/.exec(value);
    if (suffix) {
      startLine = Number(suffix[1]);
      endLine = suffix[2] ? Number(suffix[2]) : undefined;
      value = value.slice(0, suffix.index);
    }
  }
  try { value = decodeURIComponent(value); } catch { /* keep the raw text */ }
  if (!value) return undefined;
  return { path: value, ...(startLine ? { startLine } : {}), ...(endLine ? { endLine } : {}) };
}
