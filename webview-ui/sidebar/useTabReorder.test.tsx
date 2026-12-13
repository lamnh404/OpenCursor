/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { describe, expect, it } from "vitest";
import { edgeScrollStep, moveToSlot, slotForPointer } from "./useTabReorder";

describe("slotForPointer", () => {
  const mids = [50, 150, 250];
  it("picks the gap before the first midpoint the pointer is left of", () => {
    expect(slotForPointer(mids, 10)).toBe(0);
    expect(slotForPointer(mids, 100)).toBe(1);
    expect(slotForPointer(mids, 249)).toBe(2);
  });
  it("returns the end gap past the last midpoint", () => {
    expect(slotForPointer(mids, 400)).toBe(3);
    expect(slotForPointer([], 0)).toBe(0);
  });
});

describe("moveToSlot", () => {
  const tabs = ["A", "B", "C", "D"];
  it("moves an item left", () => {
    expect(moveToSlot(tabs, 3, 0)).toEqual(["D", "A", "B", "C"]);
    expect(moveToSlot(tabs, 2, 1)).toEqual(["A", "C", "B", "D"]);
  });
  it("moves an item right, accounting for its own removal", () => {
    expect(moveToSlot(tabs, 0, 4)).toEqual(["B", "C", "D", "A"]);
    expect(moveToSlot(tabs, 0, 2)).toEqual(["B", "A", "C", "D"]);
  });
  it("returns the same array for no-op drops", () => {
    expect(moveToSlot(tabs, 1, 1)).toBe(tabs);
    expect(moveToSlot(tabs, 1, 2)).toBe(tabs);
    expect(moveToSlot(tabs, -1, 0)).toBe(tabs);
  });
});

describe("edgeScrollStep", () => {
  it("does not scroll in the middle of the bar", () => {
    expect(edgeScrollStep(200, 0, 400)).toBe(0);
  });
  it("scrolls left near the left edge and right near the right edge", () => {
    expect(edgeScrollStep(5, 0, 400)).toBeLessThan(0);
    expect(edgeScrollStep(395, 0, 400)).toBeGreaterThan(0);
  });
  it("scrolls faster closer to (and past) the edge, capped", () => {
    expect(Math.abs(edgeScrollStep(2, 0, 400))).toBeGreaterThan(Math.abs(edgeScrollStep(30, 0, 400)));
    expect(edgeScrollStep(-500, 0, 400)).toBe(edgeScrollStep(-1, 0, 400));
    expect(edgeScrollStep(900, 0, 400)).toBe(edgeScrollStep(401, 0, 400));
  });
});
