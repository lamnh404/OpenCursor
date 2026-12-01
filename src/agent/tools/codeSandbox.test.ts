/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { describe, expect, it, vi } from "vitest";
import { existsSync } from "fs";
vi.mock("vscode", () => ({ workspace: {}, window: {}, Uri: {} }));
import { formatSandboxResult, networkIsolation, runSandboxedCode, toolAlias, type SandboxToolCaller } from "./codeSandbox";
import { allowedCodeTools } from "./codeToolAllowlist";
import { toolSignature, unknownArguments } from "./codeToolSignatures";
import { mcpResultForCode } from "../../integrations/mcpClient";

describe("code mode results and signatures", () => {
  it("returns only the structured result when present, so JSON.parse works", () => {
    const version = mcpResultForCode({ content: [{ type: "text", text: "19.5.3-ee" }], structuredContent: { version: "19.5.3-ee", revision: "04dbc712e7a" } });
    expect(JSON.parse(version)).toEqual({ version: "19.5.3-ee", revision: "04dbc712e7a" });
    const pipelines = mcpResultForCode({ content: [{ type: "text", text: "[]" }], structuredContent: { items: [], metadata: { page: 1 } } });
    expect(JSON.parse(pipelines)).toEqual({ items: [], metadata: { page: 1 } });
    expect(mcpResultForCode({ content: [{ type: "text", text: "plain text" }] })).toBe("plain text");
    expect(mcpResultForCode({ isError: true, content: [{ type: "text", text: "404 Not Found" }], structuredContent: { x: 1 } })).toContain("404 Not Found");
  });

  it("renders parameter types from JSON Schema, marking optional ones", () => {
    const listCommits = { type: "object", required: [], additionalProperties: false, properties: {
      project_id: { type: "string" }, path: { type: "string" }, order: { type: "string", enum: ["topo", "date"] }, first: { type: "integer" }, with_stats: { type: "boolean" },
    } };
    expect(toolSignature("gitlab_list_commits", listCommits)).toBe('gitlab_list_commits(args: { project_id?: string; path?: string; order?: "topo" | "date"; first?: number; with_stats?: boolean })');
    expect(toolSignature("g", { type: "object", required: ["id"], properties: { id: { type: "string" }, ids: { type: "array", items: { type: ["integer", "null"] } }, opt: { anyOf: [{ type: "string" }, { type: "number" }] } } }))
      .toBe("g(args: { id: string; ids?: number[]; opt?: string | number })");
    expect(toolSignature("none", {})).toBe("none(args: object)");
  });

  it("flags arguments a schema does not declare", () => {
    const schema = { type: "object", properties: { project_id: { type: "string" }, first: { type: "integer" } } };
    expect(unknownArguments(schema, { project_id: "x", per_page: 3 })).toEqual(["per_page"]);
    expect(unknownArguments(schema, { first: 3 })).toEqual([]);
    expect(unknownArguments({ type: "object" }, { anything: 1 })).toEqual([]);
  });
});

const TOOLS = ["mcp__gitlab__get_mcp_server_version", "mcp__gitlab__get_project"];
const fake: SandboxToolCaller = async (name) => name.endsWith("get_project")
  ? { text: "404 Project Not Found", isError: true }
  : { text: JSON.stringify({ version: "19.5.3-ee", name }), isError: false };
const run = (code: string, callTool: SandboxToolCaller = fake, timeoutMs = 15_000) => runSandboxedCode({ code, tools: TOOLS, callTool, limits: { timeoutMs } });
// Real isolation is enforced by the OS/Node; skip where this runtime cannot provide it.
const isolated = networkIsolation().ok;

describe("code mode allowlist and aliases", () => {
  it("matches only MCP tools, with * as the only wildcard", () => {
    const names = ["mcp__gitlab__get_project", "mcp__gitlab__add_commit", "mcp__gitlab__list_pipelines", "Shell"];
    expect(allowedCodeTools(["mcp__gitlab__get_*", "mcp__gitlab__list_*", "*"], names)).toEqual(["mcp__gitlab__get_project", "mcp__gitlab__add_commit", "mcp__gitlab__list_pipelines"]);
    expect(allowedCodeTools(["mcp__gitlab__get_*"], names)).toEqual(["mcp__gitlab__get_project"]);
    expect(allowedCodeTools(["mcp__gitlab__get.project"], names)).toEqual([]);
    expect(allowedCodeTools([], names)).toEqual([]);
    expect(allowedCodeTools(undefined, names)).toEqual([]);
  });
  it("builds JavaScript-safe aliases", () => {
    expect(toolAlias("mcp__gitlab__get_project")).toBe("gitlab_get_project");
    expect(toolAlias("mcp__my-server__list.items")).toBe("my_server_list_items");
  });
  it("requires an OS or Node network boundary", () => {
    expect(networkIsolation("darwin", "24.22.1", true)).toEqual({ ok: true, wrapper: ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny network*)"] });
    expect(networkIsolation("linux", "26.1.0", false)).toEqual({ ok: true });
    expect(networkIsolation("linux", "24.22.1", false).ok).toBe(false);
    expect(networkIsolation("win32", "24.22.1", false).ok).toBe(false);
  });
});

describe.runIf(isolated)("code sandbox (real process)", () => {
  it("calls allowlisted tools, returns results and console output", async () => {
    const callTool = vi.fn(fake);
    const result = await run(`const v = JSON.parse(await tools.gitlab_get_mcp_server_version({})); console.log("functions:", Object.keys(tools).join(",")); return { version: v.version }`, callTool);
    expect(result).toMatchObject({ ok: true, toolCalls: 1 });
    expect(JSON.parse(result.result!)).toEqual({ version: "19.5.3-ee" });
    expect(result.logs).toContain("functions: gitlab_get_mcp_server_version,gitlab_get_project");
    expect(callTool).toHaveBeenCalledWith("mcp__gitlab__get_mcp_server_version", {}, expect.any(AbortSignal));
  });

  it("raises tool errors as catchable exceptions and refuses tools outside the allowlist", async () => {
    const callTool = vi.fn(fake);
    const result = await run(`
      const out = [];
      try { await tools.gitlab_get_project({ project_id: "missing" }) } catch (e) { out.push(e.name + ": " + e.message) }
      try { await callTool("mcp__gitlab__add_commit", {}) } catch (e) { out.push(e.message) }
      out.push(typeof tools.gitlab_add_commit);
      return out`, callTool);
    expect(JSON.parse(result.result!)).toEqual([
      "ToolError: mcp__gitlab__get_project failed: 404 Project Not Found",
      "mcp__gitlab__add_commit failed: mcp__gitlab__add_commit is not available in the code sandbox",
      "undefined",
    ]);
    expect(callTool.mock.calls.map(([name]) => name)).toEqual(["mcp__gitlab__get_project"]);
  });

  it("has no require, eval, Function constructor or process", async () => {
    const result = await run(`
      const probes = {};
      for (const [k, f] of Object.entries({
        require: () => require("fs"),
        process: () => process.pid,
        eval: () => eval("1"),
        fnCtor: () => (() => {}).constructor("return process")(),
        asyncCtor: () => (async () => {}).constructor("return process")(),
        hostFn: () => callTool.constructor("return process")(),
      })) { try { probes[k] = String(f()) } catch (e) { probes[k] = "blocked" } }
      return probes`);
    expect(JSON.parse(result.result!)).toEqual({ require: "blocked", process: "blocked", eval: "blocked", fnCtor: "blocked", asyncCtor: "blocked", hostFn: "blocked" });
  });

  it("stops infinite loops at the time limit", async () => {
    const result = await run("while (true) {}", fake, 1500);
    expect(result).toMatchObject({ ok: false, error: "timeout: code exceeded 2s" });
  });

  it("reports syntax and runtime errors with the code location", async () => {
    expect((await run("return (")).error).toMatch(/SyntaxError/);
    const runtime = await run("const x = null;\nreturn x.y");
    expect(runtime.error).toMatch(/TypeError/);
    expect(runtime.error).toContain("mcp-code.js");
  });

  it("caps tool calls per run", async () => {
    const result = await runSandboxedCode({ code: "let ok = 0; for (let i = 0; i < 5; i++) { try { await tools.gitlab_get_mcp_server_version({}); ok++ } catch {} } return ok", tools: TOOLS, callTool: fake, limits: { maxToolCalls: 3 } });
    expect(result.result).toBe("3");
  });

  it("cancels on abort", async () => {
    const ac = new AbortController();
    const pending = runSandboxedCode({ code: "await new Promise(() => {})", tools: TOOLS, callTool: fake, signal: ac.signal });
    setTimeout(() => ac.abort(), 200);
    expect(await pending).toMatchObject({ ok: false, error: "cancelled" });
  });
});

describe.runIf(isolated && process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec"))("process boundary", () => {
  it("formats results for the model", () => {
    expect(formatSandboxResult({ ok: true, result: "{}", logs: "hi\n", toolCalls: 2 })).toBe("completed (2 tool calls)\n\nresult:\n{}\n\nconsole:\nhi");
    expect(formatSandboxResult({ ok: false, error: "x", logs: "", toolCalls: 1 })).toBe("failed (1 tool call)\n\nerror: x");
  });
});
