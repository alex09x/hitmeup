/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The limit history file of the worker, `<config>/worker/limits-history.json`:
// reading it, merging samples (by tool and time, pruned to 8 days), and
// rebuilding it from the stored last readings of limits.json when it is missing,
// empty or unreadable (never over a non-empty history; a file that cannot be
// parsed is first kept aside as limits-history.json.bad).

import { closeSync, fsyncSync, openSync, renameSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import type { Seen } from "./route-quota.ts";

/** The file name of the history, in the worker's folder. */
export const HISTORY_FILE = "limits-history.json";
/** How long a sample is kept (ms). */
export const HISTORY_MS = 8 * 24 * 3600 * 1000;

/** One reading of a provider's week, kept for the pace. */
export interface Sample {
  tool: string;
  weekly_left: number;
  resets_at: number | null;
  /** Unix ms when it was read. */
  at: number;
}

/** The worker's own folder of the config. */
export const workerDir = (config: string) => join(config, "worker");

/** Save `name` in the worker's folder, its directory entry synced too. */
export function persist(config: string, name: string, body: string): void {
  const d = workerDir(config);
  files.createDir(d);
  files.save(d, name, body);
  const fd = openSync(d, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const isSample = (v: unknown): v is Sample => {
  if (v === null || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.tool === "string" &&
    typeof s.at === "number" &&
    Number.isFinite(s.at) &&
    typeof s.weekly_left === "number" &&
    (s.resets_at === null || typeof s.resets_at === "number")
  );
};

const keyOf = (s: Sample) => `${s.tool}\0${s.at}`;

/**
 * The samples of all `lists`, one per tool and time (the first list's wins),
 * oldest first, those older than 8 days before `now` removed (`now`: the newest
 * sample's time).
 */
export function mergeSamples(lists: Sample[][], now?: number): Sample[] {
  const seen = new Map<string, Sample>();
  for (const list of lists) for (const s of list) if (!seen.has(keyOf(s))) seen.set(keyOf(s), s);
  const all = [...seen.values()];
  const newest = now ?? all.reduce((m, s) => Math.max(m, s.at), Number.NEGATIVE_INFINITY);
  return all.filter((s) => s.at >= newest - HISTORY_MS).sort((a, b) => a.at - b.at);
}

/** What the history file holds: its valid samples, and whether the file is damaged (cannot be parsed or is no list of samples). */
export interface HistoryFile {
  samples: Sample[];
  damaged: boolean;
}

/** Read the history file as it is; nothing is changed on disk. */
export function readHistoryFile(config: string): HistoryFile {
  let v: unknown;
  try {
    v = files.loadJson(workerDir(config), HISTORY_FILE);
  } catch {
    return { samples: [], damaged: true };
  }
  if (v === undefined) return { samples: [], damaged: false };
  if (!Array.isArray(v)) return { samples: [], damaged: true };
  const samples = v.filter(isSample);
  return { samples, damaged: v.length > 0 && samples.length === 0 };
}

/** Keep the damaged history file aside as limits-history.json.bad. */
export function setAside(config: string): void {
  const d = workerDir(config);
  try {
    renameSync(join(d, HISTORY_FILE), join(d, `${HISTORY_FILE}.bad`));
  } catch {
    // Already gone, or not movable: the new file replaces it anyway.
  }
}

/**
 * The history of the worker. A missing, empty or unreadable file is rebuilt from
 * `readings` (the stored last reading of each provider) and saved; a non-empty
 * history is never touched.
 */
export function loadHistory(config: string, readings: () => Record<string, Seen>): Sample[] {
  const file = readHistoryFile(config);
  if (file.samples.length > 0) return file.samples;
  if (file.damaged) setAside(config);
  const seed: Sample[] = [];
  for (const [tool, r] of Object.entries(readings())) {
    const s = { tool, weekly_left: r?.weekly_left, resets_at: r?.resets_at, at: r?.at };
    if (isSample(s)) seed.push(s);
  }
  const merged = mergeSamples([seed]);
  if (merged.length > 0) persist(config, HISTORY_FILE, JSON.stringify(merged));
  return merged;
}
