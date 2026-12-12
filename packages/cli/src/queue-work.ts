/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The work folder of a Queue job: the end-of-run command reaches each copy in it,
// at the start (an old folder), on failure and at the end, through the Run's ledger.

import { mkdirSync } from "node:fs";
import { fail } from "./failure.ts";
import type { RunnerConfig } from "./runner-config.ts";
import type { EndCommandOptions } from "./runner-end-command.ts";
import { endAndRemove } from "./runner-end-ledger.ts";
import { discard, indexPath, runsRoot } from "./runner-place.ts";

/** What one landing of a Queue entry works with. */
export type Landing = {
  state: string;
  cfg: RunnerConfig;
  addr: string;
  q: Record<string, unknown>;
  cancel: Promise<string>;
  say: (t: string) => void;
  end: EndCommandOptions;
  h: { run: { id: string; mode: string } } & Record<string, unknown>;
  w: string;
  url: string;
  branch: string;
  name: string;
  /** An explicit old commit of the local store, used instead of the remote base. */
  after?: string | undefined;
};

/** End and remove the folder `w` of Run `id`; whether it was kept (a scan error, or a ledger that fails). */
async function endWork(w: string, state: string, id: string, end: EndCommandOptions) {
  const ended = await endAndRemove(w, runsRoot(state), indexPath(state, id, "ended"), end);
  // A fresh start of the same Run id ends the old copies, then clears the ledger.
  if (!ended.kept) discard(indexPath(state, id, "ended"));
  return ended.kept;
}

/**
 * Make a clean work folder: an old one gets the command once per old copy
 * before it is replaced. An old folder that was kept (a scan error) is left
 * untouched, and the job fails with the reason.
 */
export async function startWork(
  w: string,
  state: string,
  id: string,
  end: EndCommandOptions,
  say: (t: string) => void,
): Promise<void> {
  if (await endWork(w, state, id, end)) {
    const why = `The Queue work folder ${w} was kept, not replaced: its copies could not all be ended. The job did not start.`;
    say(why);
    throw fail("client.config", why);
  }
  mkdirSync(w, { recursive: true });
}

/** The end of the job, whatever its result: the copies get the command, then the folder goes. */
export async function finishWork(
  w: string,
  state: string,
  id: string,
  end: EndCommandOptions,
  say: (t: string) => void,
): Promise<void> {
  try {
    if (await endWork(w, state, id, end)) say(`The Queue work folder ${w} was kept.`);
  } catch (e) {
    say(`The Queue work folder ${w} was not ended: ${(e as Error).message}`);
  }
}
