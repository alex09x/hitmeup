/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The state file of pace-verify: the start record is saved so that a restarted
// command continues the wait instead of starting over. The verdict record is
// written next to it.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ByProvider, Verdict } from "./pace-verify-verdict.ts";

export interface StartRecord {
  /** When the starting balances were read, unix ms. */
  at: number;
  left: ByProvider;
}

export interface VerdictRecord extends Verdict {
  start: StartRecord;
  end: { at: number; left: ByProvider };
  build_fix_share: ByProvider;
  forecast: ByProvider;
}

const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** The saved start record, or undefined when there is none (an unreadable file is an error). */
export function loadStart(file: string): StartRecord | undefined {
  if (!existsSync(file)) return undefined;
  const j = JSON.parse(readFileSync(file, "utf8")) as Partial<StartRecord>;
  if (!isNum(j.at) || !isNum(j.left?.claude) || !isNum(j.left?.codex)) {
    throw new Error(
      `The state file ${file} is not a pace-verify start record; remove it to start over.`,
    );
  }
  return { at: j.at, left: { claude: j.left.claude, codex: j.left.codex } };
}

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function saveStart(file: string, s: StartRecord): void {
  writeAtomic(file, `${JSON.stringify(s, null, 2)}\n`);
}

/** Where the verdict record goes: next to the state file. */
export const verdictFile = (state: string): string =>
  join(dirname(state), "pace-verify-verdict.json");

export function saveVerdict(state: string, v: VerdictRecord): string {
  const file = verdictFile(state);
  writeAtomic(file, `${JSON.stringify(v, null, 2)}\n`);
  return file;
}
