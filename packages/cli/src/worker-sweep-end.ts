/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end-of-run command for a Run folder the daily sweep is about to remove:
// the same helper and ledger as the Runner's cleanup, so a copy that forget()
// already ended gets no second call. Every outcome line goes to the Run's own
// log (a sink found by Run id, outside the folder, so it outlives it) and, with
// the Run id, to the worker log.

import { basename } from "node:path";
import type { EndOfRun } from "./runner-end-command.ts";
import { endAndRemove } from "./runner-end-ledger.ts";
import { discard } from "./runner-place.ts";

export type SweepEnd = {
  quarantined?: (id: string) => boolean;
  /** The `end_of_run` setting of the worker file; without it no command runs (a scan error still keeps the folder). */
  setting?: EndOfRun | undefined;
  /** The Runner's ledger file of Run `id`, the one forget() uses. */
  ledgerFor: (id: string) => string;
  /** The Run's own log sink, found by Run id. */
  runLog: (id: string) => (line: string) => void;
  /** The worker log. */
  workerLog: (line: string) => void;
};

/**
 * End the copies in Run folder `run` and remove it. True when the folder is
 * gone; false when it was kept (a scan error, a ledger that could not be
 * kept, or a removal that left something).
 */
export async function endSweptRun(
  run: string,
  root: string,
  end: SweepEnd,
  prepare: () => void,
  canRemove?: () => boolean,
): Promise<boolean> {
  const id = basename(run);
  if (end.quarantined?.(id)) return false;
  const ledger = end.ledgerFor(id);
  const log = (line: string) => {
    try {
      end.runLog(id)(line);
    } catch {
      // A log that fails is no fault of the Run.
    }
    try {
      end.workerLog(`run ${id}: ${line}`);
    } catch {
      // Nor is this one.
    }
  };
  const ended = await endAndRemove(
    run,
    root,
    ledger,
    { setting: end.setting, log },
    {
      prepare,
      ...(canRemove === undefined ? {} : { canRemove }),
    },
  );
  if (ended.kept) return false;
  discard(ledger);
  return true;
}
