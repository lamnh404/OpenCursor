/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

// Browser-style tab dragging built on pointer events. Native HTML5 drag and
// drop is unreliable inside VS Code webviews, and it cannot provide a tab that
// follows the cursor or edge auto-scroll, so the drag is tracked manually.
import * as React from "react";

const DRAG_THRESHOLD_PX = 4;
const EDGE_PX = 40;
const MAX_SCROLL_STEP_PX = 16;

/** Gap index (0..n) a tab dropped at content-x `x` lands in, given tab midpoints. */
export function slotForPointer(midpoints: readonly number[], x: number): number {
  const i = midpoints.findIndex((m) => x < m);
  return i === -1 ? midpoints.length : i;
}

/** Move item `from` into gap `slot` (gap indexes refer to the pre-move order).
 *  Returns the same array when the move is a no-op. */
export function moveToSlot<T>(list: T[], from: number, slot: number): T[] {
  if (from < 0 || from >= list.length || slot === from || slot === from + 1) return list;
  const next = list.slice();
  const [item] = next.splice(from, 1);
  next.splice(slot > from ? slot - 1 : slot, 0, item);
  return next;
}

/** Per-frame scroll delta when the pointer is near (or past) an edge of the bar. */
export function edgeScrollStep(clientX: number, left: number, right: number): number {
  const edge = Math.min(EDGE_PX, (right - left) / 4);
  if (edge <= 0) return 0;
  if (clientX < left + edge) return -Math.ceil(MAX_SCROLL_STEP_PX * Math.min(1, (left + edge - clientX) / edge));
  if (clientX > right - edge) return Math.ceil(MAX_SCROLL_STEP_PX * Math.min(1, (clientX - (right - edge)) / edge));
  return 0;
}

interface DragState {
  id: string;
  el: HTMLElement;
  pointerId: number;
  startClientX: number;
  startContentX: number;
  /** Content width before the drag; the moving tab must not grow the scroll area. */
  contentWidth: number;
  tabLeft: number;
  tabWidth: number;
  lastClientX: number;
  active: boolean;
  slot: number;
  raf: number;
  cleanup: () => void;
}

export function useTabReorder({ barRef, indicatorRef, onDrop }: {
  barRef: React.RefObject<HTMLDivElement | null>;
  indicatorRef: React.RefObject<HTMLDivElement | null>;
  onDrop: (id: string, slot: number) => void;
}) {
  const dragRef = React.useRef<DragState | null>(null);
  const suppressClickRef = React.useRef(false);
  const onDropRef = React.useRef(onDrop);
  onDropRef.current = onDrop;
  const [draggingId, setDraggingId] = React.useState<string | null>(null);

  const layout = React.useCallback(() => {
    const bar = barRef.current, d = dragRef.current;
    if (!bar || !d || !d.active) return;
    const rect = bar.getBoundingClientRect();
    const x = Math.max(0, Math.min(d.lastClientX - rect.left + bar.scrollLeft, d.contentWidth));
    const minShift = -d.tabLeft, maxShift = d.contentWidth - d.tabLeft - d.tabWidth;
    const shift = Math.max(minShift, Math.min(x - d.startContentX, maxShift));
    d.el.style.transform = `translateX(${shift}px)`;

    const tabs = Array.from(bar.querySelectorAll<HTMLElement>("[data-tab-id]"));
    const from = tabs.findIndex((t) => t.dataset.tabId === d.id);
    const slot = slotForPointer(tabs.map((t) => t.offsetLeft + t.offsetWidth / 2), x);
    d.slot = slot;

    const indicator = indicatorRef.current;
    if (!indicator) return;
    if (from === -1 || slot === from || slot === from + 1 || tabs.length === 0) {
      indicator.style.display = "none";
      return;
    }
    const gap = parseFloat(getComputedStyle(bar).columnGap) || 0;
    const edge = slot < tabs.length
      ? tabs[slot].offsetLeft - gap / 2
      : tabs[tabs.length - 1].offsetLeft + tabs[tabs.length - 1].offsetWidth + gap / 2;
    const width = indicator.offsetWidth || 2;
    const left = Math.max(0, Math.min(edge - width / 2, d.contentWidth - width));
    indicator.style.transform = `translateX(${left}px)`;
    indicator.style.display = "block";
  }, [barRef, indicatorRef]);

  const end = React.useCallback((commit: boolean) => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    d.cleanup();
    cancelAnimationFrame(d.raf);
    if (!d.active) return;
    d.el.style.transform = "";
    try { d.el.releasePointerCapture?.(d.pointerId); } catch { /* already released */ }
    if (indicatorRef.current) indicatorRef.current.style.display = "none";
    document.body.classList.remove("tab-dragging");
    setDraggingId(null);
    // The click that follows pointerup must not also select/close the tab.
    suppressClickRef.current = true;
    setTimeout(() => { suppressClickRef.current = false; }, 0);
    if (commit) onDropRef.current(d.id, d.slot);
  }, [indicatorRef]);

  const tick = React.useCallback(() => {
    const bar = barRef.current, d = dragRef.current;
    if (!bar || !d || !d.active) return;
    const maxScroll = d.contentWidth - bar.clientWidth;
    if (maxScroll > 0) {
      const rect = bar.getBoundingClientRect();
      const step = edgeScrollStep(d.lastClientX, rect.left, rect.right);
      if (step) bar.scrollLeft = Math.max(0, Math.min(bar.scrollLeft + step, maxScroll));
    }
    layout();
    d.raf = requestAnimationFrame(tick);
  }, [barRef, layout]);

  const onPointerDown = React.useCallback((e: React.PointerEvent<HTMLElement>, id: string) => {
    if (e.button !== 0 || dragRef.current) return;
    if ((e.target as HTMLElement).closest(".tab-close")) return;
    const bar = barRef.current;
    if (!bar) return;
    const el = e.currentTarget;
    const rect = bar.getBoundingClientRect();
    const onMove = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d || ev.pointerId !== d.pointerId) return;
      d.lastClientX = ev.clientX;
      if (!d.active) {
        if (Math.abs(ev.clientX - d.startClientX) < DRAG_THRESHOLD_PX) return;
        d.active = true;
        try { d.el.setPointerCapture?.(d.pointerId); } catch { /* pointer already gone */ }
        document.body.classList.add("tab-dragging");
        setDraggingId(d.id);
        d.raf = requestAnimationFrame(tick);
      }
      ev.preventDefault();
      layout();
    };
    const onUp = (ev: PointerEvent) => { if (ev.pointerId === dragRef.current?.pointerId) end(true); };
    const onCancel = (ev: PointerEvent) => { if (ev.pointerId === dragRef.current?.pointerId) end(false); };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape" && dragRef.current?.active) { ev.preventDefault(); end(false); } };
    const onBlur = () => end(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    bar.addEventListener("scroll", layout);
    dragRef.current = {
      id, el, pointerId: e.pointerId,
      startClientX: e.clientX,
      startContentX: e.clientX - rect.left + bar.scrollLeft,
      contentWidth: bar.scrollWidth,
      tabLeft: el.offsetLeft,
      tabWidth: el.offsetWidth,
      lastClientX: e.clientX,
      active: false, slot: -1, raf: 0,
      cleanup: () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("blur", onBlur);
        bar.removeEventListener("scroll", layout);
      },
    };
  }, [barRef, end, layout, tick]);

  React.useEffect(() => () => end(false), [end]);

  const consumeClick = React.useCallback(() => suppressClickRef.current, []);

  return { draggingId, onPointerDown, consumeClick };
}
