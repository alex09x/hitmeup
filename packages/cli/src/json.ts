/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reading the server's JSON replies as Rust's serde_json::Value is read:
// a missing key or another type gives the default, never a throw.

export type Json = unknown;

const isObject = (v: Json): v is Record<string, Json> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** `v[k]`, or undefined. */
export const at = (v: Json, k: string): Json =>
  isObject(v) && Object.hasOwn(v, k) ? v[k] : undefined;

/** `v[k]` as a string, or "". */
export function str(v: Json, k: string): string {
  const x = at(v, k);
  return typeof x === "string" ? x : "";
}

/** `v[k]` as a string, or undefined. */
export function maybeStr(v: Json, k: string): string | undefined {
  const x = at(v, k);
  return typeof x === "string" ? x : undefined;
}

/** `v[k]` as an integer, or `or`. */
export function int(v: Json, k: string, or = 0): number {
  const x = at(v, k);
  return typeof x === "number" && Number.isInteger(x) ? x : or;
}

/** `v[k]` as an array, or []. */
export function list(v: Json, k: string): Json[] {
  const x = at(v, k);
  return Array.isArray(x) ? x : [];
}

/** `v[k]` is an object. */
export const hasObject = (v: Json, k: string) => isObject(at(v, k));

/** A value as serde_json prints it: JSON, `null` when missing. */
export const shown = (v: Json) => JSON.stringify(v ?? null);
