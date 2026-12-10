import { expect, it } from "vitest";
import { agentTouchedPaths } from "./touchedPaths";
import type { Turn } from "./turns";

const tool = (name: string, input: any, subBlocks?: any[]) => ({ kind: "tool" as const, callId: name + Math.random(), name, input, status: "completed" as const, subBlocks });

it("collects paths the agent read, listed or wrote, including inside subagents", () => {
  const turns: Turn[] = [
    { role: "user", text: "go" },
    { role: "assistant", blocks: [
      { kind: "text", text: "hi" },
      tool("Read", { path: "/tmp/h752b/inventory.txt" }),
      tool("Write", { path: "/tmp/out.md" }),
      tool("EditNotebook", { target_notebook: "/tmp/n.ipynb" }),
      tool("Task", {}, [tool("Read", { path: "/var/log/sub.txt" })]),
    ] },
  ];
  expect([...agentTouchedPaths(turns)].sort()).toEqual(["/tmp/h752b/inventory.txt", "/tmp/n.ipynb", "/tmp/out.md", "/var/log/sub.txt"]);
});

it("ignores other tools, commands and empty paths", () => {
  const turns: Turn[] = [{ role: "assistant", blocks: [
    tool("Shell", { command: "cat /etc/passwd", working_directory: "/etc" }),
    tool("Grep", { path: "/etc" }),
    tool("Read", { path: "  " }),
    tool("Read", {}),
  ] }];
  expect(agentTouchedPaths(turns).size).toBe(0);
  expect(agentTouchedPaths(undefined).size).toBe(0);
});
