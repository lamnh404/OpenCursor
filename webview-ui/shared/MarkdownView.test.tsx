/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
vi.mock("./vscode", () => ({ vscode: { postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() } }));
import { vscode } from "./vscode";
import { copyCodeFromButton, MarkdownView, patchMarkdownBlocks } from "./MarkdownView";
import { renderMarkdownBlocks } from "./markdown";
import { parseLocalFileLink } from "./localLink";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => { root.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.mocked(vscode.postMessage).mockClear(); });

const mountCode = (source: string) => {
  patchMarkdownBlocks(root, [], renderMarkdownBlocks(source));
  return root.querySelector<HTMLButtonElement>("button.code-copy")!;
};

it("adds a copy button to each fenced code block and none to inline code", () => {
  patchMarkdownBlocks(root, [], renderMarkdownBlocks("Use `x` here.\n\n```js\nconst a = 1;\n```\n\n```py\nprint(1)\n```"));
  expect(root.querySelectorAll(".code-block button.code-copy")).toHaveLength(2);
  expect(root.querySelectorAll("p button")).toHaveLength(0);
});

it("copies the code text without the trailing newline and confirms on the button", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const button = mountCode("```js\nconst a = 1;\nconsole.log(a);\n```");
  copyCodeFromButton(button);
  await vi.advanceTimersByTimeAsync(0);
  expect(writeText).toHaveBeenCalledWith("const a = 1;\nconsole.log(a);");
  expect(button.textContent).toBe("Copied");
  await vi.advanceTimersByTimeAsync(1500);
  expect(button.textContent).toBe("Copy");
});

it("falls back to a selection copy when the clipboard API is denied", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
  const exec = vi.fn(() => true);
  (document as any).execCommand = exec;
  const button = mountCode("```\nplain\n```");
  copyCodeFromButton(button);
  await vi.advanceTimersByTimeAsync(0);
  expect(exec).toHaveBeenCalledWith("copy");
  expect(button.textContent).toBe("Copied");
  expect(document.querySelector("textarea")).toBeNull();
});

it("reports a failure instead of claiming the copy worked", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
  (document as any).execCommand = vi.fn(() => false);
  const button = mountCode("```\nplain\n```");
  copyCodeFromButton(button);
  await vi.advanceTimersByTimeAsync(0);
  expect(button.textContent).toBe("Failed");
});

it.each([
  ["/Users/liam/code/OpenCursor/note.js", { path: "/Users/liam/code/OpenCursor/note.js" }],
  ["/tmp/h752b/inventory.txt", { path: "/tmp/h752b/inventory.txt" }],
  ["src/app.ts", { path: "src/app.ts" }],
  ["./src/app.ts", { path: "./src/app.ts" }],
  ["src/app.ts:12", { path: "src/app.ts", startLine: 12 }],
  ["src/app.ts:12:5", { path: "src/app.ts", startLine: 12 }],
  ["src/app.ts:12-20", { path: "src/app.ts", startLine: 12, endLine: 20 }],
  ["src/app.ts#L12", { path: "src/app.ts", startLine: 12 }],
  ["src/app.ts#L12-L20", { path: "src/app.ts", startLine: 12, endLine: 20 }],
  ["/Users/liam/my%20notes/a.md", { path: "/Users/liam/my notes/a.md" }],
  ["file:///Users/liam/a.js", { path: "/Users/liam/a.js" }],
  ["file:///C:/Users/liam/a.js", { path: "C:/Users/liam/a.js" }],
  ["C:\\Users\\liam\\a.js", { path: "C:\\Users\\liam\\a.js" }],
])("treats %s as a local file link", (href, expected) => {
  expect(parseLocalFileLink(href)).toEqual(expected);
});

it.each(["https://example.com/a.js", "http://x.io", "mailto:me@example.com", "#heading", "", "//server/share/a.js", "\\\\server\\share", "vscode://x/y", "javascript:alert(1)", "command:workbench.action.reload"])("leaves %j alone", (href) => {
  expect(parseLocalFileLink(href)).toBeUndefined();
});

async function mountView(text: string) {
  const host = document.createElement("div");
  root.append(host);
  await act(async () => { createRoot(host).render(React.createElement(MarkdownView, { text })); });
  return host;
}

it("opens a clicked local file link in the editor instead of navigating", async () => {
  const host = await mountView("Here it is: [note.js](/Users/liam/code/OpenCursor/note.js) and [line](src/a.ts:7)");
  const [first, second] = Array.from(host.querySelectorAll("a"));
  expect(first.getAttribute("href")).toBe("/Users/liam/code/OpenCursor/note.js");
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  first.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(vscode.postMessage).toHaveBeenCalledWith({ type: "openFile", path: "/Users/liam/code/OpenCursor/note.js" });
  second.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "openFile", path: "src/a.ts", startLine: 7 });
});

it("does not intercept web links", async () => {
  const host = await mountView("[docs](https://example.com/docs)");
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  host.querySelector("a")!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(vscode.postMessage).not.toHaveBeenCalled();
});
