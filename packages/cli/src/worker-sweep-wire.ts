/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The sweep's end-of-run step as the worker wires it: the setting from the
// worker file, the Runner's ledger of the Run found in the role state folders
// (the one forget() uses), and the Run log. The Run log of this program is the
// worker's own output (Runner.say writes to the same Env.out), kept outside the
// Run folder, so no copy out of the folder is needed.

import { existsSync } from "node:fs";
import { hasKeyCleanup } from "./agent-key-cleanup.ts";
import { installedLaneStates } from "./agent-key-fence.ts";
import { loadRouting } from "./route-config.ts";
import { indexPath } from "./runner-place.ts";
import type { InstallSlot } from "./worker-install.ts";
import type { SweepEnd } from "./worker-sweep-end.ts";

/** The `end` argument of sweep() for this worker. */
export function sweepEnd(
  config: string,
  jobs: InstallSlot[],
  out: (line: string) => void,
): SweepEnd {
  let setting: SweepEnd["setting"];
  try {
    setting = loadRouting(config)?.end_of_run;
  } catch (e) {
    out(`end-of-run commands not run by the sweep: ${(e as Error).message}\n`);
  }
  // Every installed role, not only the eligible ones: a Run of a role that is no
  // longer eligible still has its ledger in that role's state folder.
  const discover = () => [...installedLaneStates(config, jobs).keys()];
  let states: string[] | undefined;
  try {
    states = discover();
  } catch {
    out("Run folders kept by the sweep: installed role state could not be verified\n");
  }
  const line = (l: string) => out(`${l}\n`);
  return {
    setting,
    quarantined: (id) => {
      try {
        return discover().some((state) => hasKeyCleanup(state, id));
      } catch {
        return true;
      }
    },
    ledgerFor: (id) => {
      const found = states?.find((st) => existsSync(indexPath(st, id, "ended")));
      return indexPath(found ?? config, id, "ended");
    },
    // The Run's own log is the worker's output; the worker log line adds the Run id.
    runLog: () => line,
    workerLog: line,
  };
}
