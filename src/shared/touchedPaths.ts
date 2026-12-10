/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import type { AssistantBlock, Turn } from "./turns";

/** Tool input fields naming a file or folder the agent read, listed or wrote. */
const PATH_FIELDS: Record<string, string> = {
	Read: "path",
	Write: "path",
	StrReplace: "path",
	EditNotebook: "target_notebook",
	ListDir: "path",
};

function collect(blocks: readonly AssistantBlock[] | undefined, out: Set<string>): void {
	for (const block of blocks ?? []) {
		if (block.kind !== "tool") continue;
		const field = PATH_FIELDS[block.name];
		const value = field ? block.input?.[field] : undefined;
		if (typeof value === "string" && value.trim()) out.add(value);
		collect(block.subBlocks, out);
	}
}

/** Raw (unresolved) paths the agent read or wrote in these turns, subagents included. */
export function agentTouchedPaths(turns: readonly Turn[] | undefined): Set<string> {
	const out = new Set<string>();
	for (const turn of turns ?? []) if (turn.role === "assistant") collect(turn.blocks, out);
	return out;
}
