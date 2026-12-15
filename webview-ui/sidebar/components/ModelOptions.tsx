/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import * as React from "react";
import { Icon } from "../../shared/icons";
import type { ModelDef, ModelOption } from "../types";

export function activateFromKeyboard(event: React.KeyboardEvent<HTMLElement>, activate: () => void) {
  if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
  event.preventDefault();
  event.stopPropagation();
  activate();
}

/** Short summary of a model's options, e.g. "Low · Thinking". */
export function optionSummary(opts: ModelOption[]): string {
  const parts: string[] = [];
  for (const o of opts) {
    if (o.key === "thinking") {
      // Adaptive-only models: "adaptive" IS thinking, so label it "Thinking".
      const adaptiveOnly = !(o.values || []).includes("enabled");
      if (o.value && o.value !== "disabled") parts.push(o.value === "adaptive" && !adaptiveOnly ? "Adaptive" : "Thinking");
    } else if (o.key === "speed") {
      if (o.value === "fast") parts.push("Fast");
    } else if (o.type === "toggle") {
      if (o.value === "true") parts.push(o.label);
    } else if (o.value) {
      parts.push(VALUE_LABELS[o.value] ?? o.value);
    }
  }
  return parts.join(" · ");
}

/** Summary limited to the options worth showing on a picker trigger. */
export function triggerSummary(model: ModelDef | undefined): string {
  return model ? optionSummary(model.options.filter(option => ["reasoning_effort", "effort", "thinking", "speed"].includes(option.key))) : "";
}

/**
 * Thinking control: an on/off switch, with a nested "Adaptive" switch shown only
 * when the model supports BOTH adaptive and enabled. The available modes come
 * from the option's `values`:
 *  - [disabled, adaptive, enabled] → toggle + adaptive sub-switch.
 *  - [disabled, adaptive]          → toggle; on = always adaptive (no sub-switch).
 *  - [disabled, enabled]           → toggle; on = manual enabled (no sub-switch).
 */
function ThinkingControl({ value, values, onChange }: { value: string; values: string[]; onChange: (v: string) => void }) {
  const hasAdaptive = values.includes("adaptive");
  const hasEnabled = values.includes("enabled");
  const canChooseAdaptive = hasAdaptive && hasEnabled;
  const onValue = hasAdaptive ? "adaptive" : "enabled"; // what "on" turns into
  const on = value !== "disabled" && value !== "" && value != null;
  const adaptive = value === "adaptive";
  return (
    <div className="mo-thinking">
      <div className="mo-toggle" role="switch" tabIndex={0} aria-checked={on} aria-label="Thinking" onKeyDown={(event) => activateFromKeyboard(event, () => onChange(on ? "disabled" : onValue))} onClick={() => onChange(on ? "disabled" : onValue)}>
        <span className="mo-label">Thinking</span>
        <span className={"mo-switch" + (on ? " on" : "")}><span className="mo-knob" /></span>
      </div>
      {on && canChooseAdaptive && (
        <div className="mo-toggle sub" role="switch" tabIndex={0} aria-checked={adaptive} aria-label="Adaptive thinking" onKeyDown={(event) => activateFromKeyboard(event, () => onChange(adaptive ? "enabled" : "adaptive"))} onClick={() => onChange(adaptive ? "enabled" : "adaptive")}>
          <span className="mo-label">Adaptive</span>
          <span className={"mo-switch" + (adaptive ? " on" : "")}><span className="mo-knob" /></span>
        </div>
      )}
    </div>
  );
}

/** Friendly labels for option values (reasoning effort tiers etc.). */
const VALUE_LABELS: Record<string, string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  standard: "Standard",
  fast: "Fast",
};

/** Editable option groups for one model (left column of the picker). */
export function ModelOptions({ model, onChange }: { model: ModelDef; onChange: (opts: ModelOption[]) => void }) {
  const descriptionId = React.useId();
  const setOpt = (i: number, value: string) => onChange(model.options.map((o, idx) => (idx === i ? { ...o, value } : o)));
  if (model.options.length === 0) {
    return <div className="mo-empty">No options for this model.</div>;
  }
  return (
    <div className="model-options">
      {model.options.map((o, i) =>
        o.key === "thinking" ? (
          <ThinkingControl key={i} value={o.value} values={o.values || ["disabled", "adaptive", "enabled"]} onChange={(v) => setOpt(i, v)} />
        ) : o.type === "toggle" ? (
          <div
            key={i}
            className="mo-toggle"
            role="switch"
            tabIndex={0}
            aria-label={o.label}
            aria-checked={o.value === "true"}
            onKeyDown={(event) => activateFromKeyboard(event, () => setOpt(i, o.value === "true" ? "false" : "true"))}
            onClick={() => setOpt(i, o.value === "true" ? "false" : "true")}
          >
            <span className="mo-label">{o.label}</span>
            <span className={"mo-switch" + (o.value === "true" ? " on" : "")}>
              <span className="mo-knob" />
            </span>
          </div>
        ) : (
          <div key={i} className="mo-group">
            <div className="mo-group-label">{o.label}</div>
            {o.description && <p id={`${descriptionId}-${i}`} className="mo-description">{o.description}</p>}
            {(o.values || []).map((v) => (
              <div key={v} className={"mo-item" + (v === o.value ? " active" : "")} role="button" tabIndex={0} aria-label={`${o.label}: ${VALUE_LABELS[v] ?? v}`} aria-describedby={o.description ? `${descriptionId}-${i}` : undefined} aria-pressed={v === o.value} onKeyDown={(event) => activateFromKeyboard(event, () => setOpt(i, v))} onClick={() => setOpt(i, v)}>
                <span>{VALUE_LABELS[v] ?? v}</span>
                {v === o.value && <Icon name="check" className="mo-check" />}
              </div>
            ))}
          </div>
        )
      )}
    </div>
  );
}

export function ModelRow({
  m,
  selected,
  editingId,
  onSelect,
  onEdit,
  onReset,
}: {
  m: ModelDef;
  selected: string;
  editingId: string | null;
  onSelect: (id: string) => void;
  /** Omitted when options cannot be saved here; the row then hides its edit actions. */
  onEdit?: (id: string) => void;
  onReset?: (id: string) => void;
}) {
  const editable = m.options.length > 0 && !!onEdit && !!onReset;
  const [reset, setReset] = React.useState(false);
  const doReset = () => {
    onReset?.(m.id);
    setReset(true);
    setTimeout(() => setReset(false), 1000);
  };
  return (
    <div
      className={"model-item" + (m.id === selected ? " active" : "") + (m.id === editingId ? " editing" : "")}
      role="button"
      tabIndex={0}
      aria-label={`Select ${m.name}`}
      aria-pressed={m.id === selected}
      onKeyDown={(event) => activateFromKeyboard(event, () => onSelect(m.id))}
      onClick={() => onSelect(m.id)}
    >
      <span className="model-item-name">{m.name}</span>
      {optionSummary(m.options) && <span className="model-item-sum">{optionSummary(m.options)}</span>}
      {editable && (
        <span className="model-item-actions" onClick={(e) => e.stopPropagation()}>
          <button className={"mia-btn" + (reset ? " ok" : "")} title="Reset options" onClick={doReset}>
            <Icon name={reset ? "check" : "reset"} />
          </button>
          <button className="mia-btn" title="Edit options" onClick={() => onEdit?.(m.id)}>
            <Icon name="edit" />
          </button>
        </span>
      )}
      {m.id === selected && <Icon name="check" className="model-item-check" />}
    </div>
  );
}

export function HeadReset({ onReset }: { onReset: () => void }) {
  const [ok, setOk] = React.useState(false);
  return (
    <button
      className={"mp-reset" + (ok ? " ok" : "")}
      title="Reset to defaults"
      onClick={() => {
        onReset();
        setOk(true);
        setTimeout(() => setOk(false), 1000);
      }}
    >
      <Icon name={ok ? "check" : "reset"} />
    </button>
  );
}
