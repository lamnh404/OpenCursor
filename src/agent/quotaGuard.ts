/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import type { OAuthLimit } from "./oauth/types";

export const DEFAULT_QUOTA_GUARD_PERCENT = 2;
/** Quota endpoints are polled at most this often; checks never block a request. */
const CHECK_INTERVAL_MS = 60_000;
/** Used when a low window reports no reset time. */
const UNKNOWN_RESET_MS = 60 * 60_000;

export interface QuotaGuardTrip {
  /** Lowest remaining percentage among the windows at or below the threshold. */
  percent: number;
  /** Window label, e.g. "Session (5h)" or "Weekly (7d)". */
  label: string;
  /** When every low window has reset. */
  resetAt: number;
}

/**
 * One guard per run tree. Only the main agent checks the quota; `tripped` is
 * the signal its subagents read, so they all stop at their next safe boundary
 * once any watched window runs low.
 */
export class QuotaGuard {
  tripped?: QuotaGuardTrip;
  /** Set after a guard pause ends; a run never trips twice. */
  disarmed = false;
  private lastCheck = Number.NEGATIVE_INFINITY;
  private checking = false;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: { percent: number; fetchLimits: () => Promise<OAuthLimit[]>; intervalMs?: number }) {}

  get percent(): number { return this.options.percent; }

  /** Keep checking while subagents run: the main agent may be blocked on them and reach no boundary of its own. */
  watch(): void {
    this.poke();
    if (this.timer) return;
    // Ticks are finer than the interval so timer jitter cannot skip a whole check; `poke` does the throttling.
    this.timer = setInterval(() => this.poke(), (this.options.intervalMs ?? CHECK_INTERVAL_MS) / 4);
    this.timer.unref?.();
  }

  unwatch(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Start a background check when due; the result is read at the next boundary. */
  poke(now = Date.now()): void {
    if (this.disarmed || this.tripped || this.checking) return;
    if (now - this.lastCheck < (this.options.intervalMs ?? CHECK_INTERVAL_MS)) return;
    this.lastCheck = now;
    this.checking = true;
    void this.options.fetchLimits()
      .then((limits) => { if (!this.disarmed) this.tripped ??= evaluateQuotaGuard(limits, this.options.percent, Date.now()); })
      .catch(() => { /* quota endpoints are advisory */ })
      .finally(() => { this.checking = false; });
  }
}

export function evaluateQuotaGuard(limits: OAuthLimit[], percent: number, now = Date.now()): QuotaGuardTrip | undefined {
  if (!(percent > 0)) return undefined;
  const low = limits.filter((limit) => Number.isFinite(limit.remaining) && limit.remaining <= percent);
  if (!low.length) return undefined;
  const lowest = low.reduce((a, b) => (b.remaining < a.remaining ? b : a));
  const resets = low.map((limit) => (typeof limit.resetsAt === "number" && limit.resetsAt > now ? limit.resetsAt : now + UNKNOWN_RESET_MS));
  return { percent: lowest.remaining, label: lowest.label, resetAt: Math.max(...resets) };
}
