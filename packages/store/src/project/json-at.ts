/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reading a field of a JSON body as SQLite's json_extract sees it, the way
// the Rust store reads one (`SELECT json_extract(?1, ?2)` into a typed
// value): the copies of another project's messages are read this way.

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";

/** The value at `path` (null when absent or JSON null). */
export const jsonAt = (c: Database, body: string, path: string) =>
  c
    .query<{ v: string | number | null }, [string, string]>("SELECT json_extract(?1, ?2) AS v")
    .get(body, path)?.v ?? null;

/** The value at `path` as text (null when absent). */
export function textAt(c: Database, body: string, path: string): string | null {
  const v = jsonAt(c, body, path);
  return v === null ? null : String(v);
}

/** An integer the body must have (as rusqlite's i64 read: anything else is a database error). */
export function intAt(c: Database, body: string, path: string): number {
  const v = jsonAt(c, body, path);
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new StoreError({ kind: "sqlite", message: `Invalid column type at ${path}` });
  }
  return v;
}
