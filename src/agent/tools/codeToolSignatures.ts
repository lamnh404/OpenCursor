/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

/** Compact TypeScript-like types from JSON Schema, so the model writes valid arguments for sandbox calls. */

type Schema = Record<string, any>;

const MAX_PROPS = 25;

function typeOf(schema: Schema | undefined, depth: number): string {
  if (!schema || typeof schema !== "object") return "any";
  if (Array.isArray(schema.enum) && schema.enum.length && schema.enum.length <= 12) return schema.enum.map((v: unknown) => JSON.stringify(v)).join(" | ");
  if ("const" in schema) return JSON.stringify(schema.const);
  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants) && variants.length) return [...new Set(variants.map((v: Schema) => typeOf(v, depth)))].join(" | ");
  const type = Array.isArray(schema.type) ? schema.type.filter((t: string) => t !== "null")[0] : schema.type;
  if (type === "string") return "string";
  if (type === "integer" || type === "number") return "number";
  if (type === "boolean") return "boolean";
  if (type === "array") return `${wrap(typeOf(schema.items, depth))}[]`;
  if (type === "object" || schema.properties) return depth >= 2 ? "object" : objectType(schema, depth + 1);
  return "any";
}

const wrap = (t: string) => t.includes(" | ") ? `(${t})` : t;

function objectType(schema: Schema, depth: number): string {
  const props = Object.entries((schema.properties ?? {}) as Record<string, Schema>);
  if (!props.length) return "object";
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
  const fields = props.slice(0, MAX_PROPS).map(([key, value]) => `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}${required.has(key) ? "" : "?"}: ${typeOf(value, depth)}`);
  if (props.length > MAX_PROPS) fields.push("…");
  return `{ ${fields.join("; ")} }`;
}

/** `name(args: {...})` for one tool; required parameters have no `?`. */
export function toolSignature(alias: string, inputSchema: unknown): string {
  const schema = (inputSchema && typeof inputSchema === "object" ? inputSchema : {}) as Schema;
  return `${alias}(args: ${objectType(schema, 1)})`;
}

/**
 * Top-level argument names a closed schema (`additionalProperties: false`)
 * does not declare. Open or composed schemas accept extra keys, exactly as
 * direct calls do, so they never report any.
 */
export function unknownArguments(inputSchema: unknown, args: Record<string, unknown>): string[] {
  const schema = inputSchema as Schema | undefined;
  const props = schema?.properties;
  if (!props || typeof props !== "object" || schema?.additionalProperties !== false) return [];
  if (schema.patternProperties || schema.allOf || schema.anyOf || schema.oneOf || schema.$ref) return [];
  return Object.keys(args).filter(key => !Object.hasOwn(props, key));
}
