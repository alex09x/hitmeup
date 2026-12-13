/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { hasKeyCleanups } from "./agent-key-cleanup.ts";
import * as answers from "./host-answers.ts";
import type { Role } from "./worker-policy.ts";

const hasFiles = (p: string) => {
  try {
    return readdirSync(p).length > 0;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
};

/** Whether the lane folder `d` holds unsettled work of `role`; a corrupt journal still counts. */
export function recoveryOnlyAt(d: string, role: Role): boolean {
  if (role === "chat") return answers.allAt(d).some((a) => a.parked === null);
  if (role === "queue") return existsSync(join(d, "observed.json")) || hasFiles(join(d, "cleanup"));
  return (
    hasFiles(join(d, "runs")) ||
    (role === "shape" && hasFiles(join(d, "coordinate-jobs"))) ||
    hasFiles(join(d, "salvage-notices")) ||
    hasKeyCleanups(d)
  );
}

export function journalsAt(d: string, role: Role): boolean {
  if (recoveryOnlyAt(d, role)) return true;
  if (role === "chat") return false;
  return ["claim.json", "shape-claim.json", "plan-review-claim.json"].some((n) =>
    existsSync(join(d, n)),
  );
}
