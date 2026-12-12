/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rollout guard of the limit history. A deploy command runs with the user's
// environment, without HMU_CONFIG_DIR, and may delete, truncate or replace the
// worker's limits-history.json. The guard takes a snapshot of the file before
// the deploy steps run and, after them (whatever their outcome), merges every
// sample of the snapshot that is missing back and saves it. The result of the
// steps is returned (or thrown) as it was.

import {
  HISTORY_FILE,
  mergeSamples,
  persist,
  readHistoryFile,
  type Sample,
  setAside,
} from "./route-history.ts";

/** The samples of the worker's history file now (nothing is changed on disk). */
export const snapshotHistory = (config: string): Sample[] => readHistoryFile(config).samples;

/**
 * Merge the samples of `snapshot` that the history file lost back into it and
 * save it; how many were restored. A file that cannot be parsed is kept aside
 * as limits-history.json.bad. A file that lost nothing is not written.
 */
export function restoreHistory(config: string, snapshot: Sample[]): number {
  const file = readHistoryFile(config);
  const have = new Set(file.samples.map((s) => `${s.tool}\0${s.at}`));
  const merged = mergeSamples([file.samples, snapshot]);
  const back = merged.filter((s) => !have.has(`${s.tool}\0${s.at}`)).length;
  if (back === 0) return 0;
  if (file.damaged) setAside(config);
  persist(config, HISTORY_FILE, JSON.stringify(merged));
  return back;
}

/**
 * Run `run` (the deploy steps) with the history of worker `config` guarded: what
 * it lost of the history is restored afterwards and noted through `log`. A
 * failure of the guard itself never changes the outcome of `run`.
 */
export async function guardHistory<T>(
  config: string,
  log: (line: string) => void,
  run: () => Promise<T>,
): Promise<T> {
  let snapshot: Sample[] = [];
  try {
    snapshot = snapshotHistory(config);
  } catch {
    // No snapshot: nothing can be restored, the steps still run.
  }
  try {
    return await run();
  } finally {
    try {
      const n = restoreHistory(config, snapshot);
      if (n > 0)
        log(
          `limit history: ${n} sample${n === 1 ? "" : "s"} lost during the deploy restored in ${HISTORY_FILE}`,
        );
    } catch {
      // The deploy's own result stands.
    }
  }
}
