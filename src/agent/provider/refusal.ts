/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

// Kept dependency-free so the agent loop can classify refusals even when the
// provider module is replaced (tests) or the error crossed a wrapper that only
// preserved its message (API key pool redaction, protocol adapters).
const REFUSAL_MESSAGE = /safety classifier|Provider stopped with (?:refusal|content_filter)/i;

/** True when a provider's safety classifier blocked the request; another model may answer it. */
export function isRefusalError(e: unknown): boolean {
  if ((e as { refusal?: boolean } | undefined)?.refusal === true) return true;
  return e instanceof Error && REFUSAL_MESSAGE.test(e.message);
}
