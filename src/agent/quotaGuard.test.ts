/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import { describe, expect, it, vi } from "vitest";
import { evaluateQuotaGuard, QuotaGuard } from "./quotaGuard";

const NOW = 1_000_000;

describe("evaluateQuotaGuard", () => {
  it("trips at or below the threshold and waits for every low window", () => {
    const trip = evaluateQuotaGuard([
      { label: "Session (5h)", remaining: 1.5, limit: 100, resetsAt: NOW + 60_000 },
      { label: "Weekly (7d)", remaining: 2, limit: 100, resetsAt: NOW + 600_000 },
      { label: "Opus", remaining: 40, limit: 100, resetsAt: NOW + 9_000_000 },
    ], 2, NOW);
    expect(trip).toEqual({ percent: 1.5, label: "Session (5h)", resetAt: NOW + 600_000 });
  });

  it("stays off above the threshold or when disabled", () => {
    expect(evaluateQuotaGuard([{ label: "Session", remaining: 2.1, limit: 100 }], 2, NOW)).toBeUndefined();
    expect(evaluateQuotaGuard([{ label: "Session", remaining: 0, limit: 100 }], 0, NOW)).toBeUndefined();
  });

  it("assumes an hour when a low window has no reset time", () => {
    expect(evaluateQuotaGuard([{ label: "Session", remaining: 1, limit: 100 }], 2, NOW)?.resetAt).toBe(NOW + 3_600_000);
  });
});

describe("QuotaGuard", () => {
  it("polls at most once per interval and never after disarming", async () => {
    const fetchLimits = vi.fn(async () => [{ label: "Session", remaining: 1, limit: 100, resetsAt: Date.now() + 1000 }]);
    const guard = new QuotaGuard({ percent: 2, fetchLimits, intervalMs: 60_000 });
    guard.poke(0);
    guard.poke(1000);
    await vi.waitFor(() => expect(guard.tripped).toBeDefined());
    expect(fetchLimits).toHaveBeenCalledTimes(1);
    guard.disarmed = true;
    guard.tripped = undefined;
    guard.poke(120_000);
    expect(fetchLimits).toHaveBeenCalledTimes(1);
  });

  it("keeps checking on a timer until unwatched", async () => {
    vi.useFakeTimers();
    try {
      const fetchLimits = vi.fn(async () => [{ label: "Session", remaining: 50, limit: 100 }]);
      const guard = new QuotaGuard({ percent: 2, fetchLimits, intervalMs: 60_000 });
      guard.watch();
      guard.watch();
      expect(fetchLimits).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetchLimits).toHaveBeenCalledTimes(3);
      guard.unwatch();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("treats quota endpoint failures as advisory", async () => {
    const guard = new QuotaGuard({ percent: 2, fetchLimits: async () => { throw new Error("offline"); } });
    guard.poke(0);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(guard.tripped).toBeUndefined();
  });
});
