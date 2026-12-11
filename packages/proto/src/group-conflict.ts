/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the Queue adds to its red result when the base does not merge into the
// branch of a group: the branch and the conflicting paths. The server makes
// the group's Ticket wait for the lead and opens one Request to fix the branch.

import { z } from "zod";

export const GROUP_CONFLICT_PATHS_MAX = 50;

export const GroupConflict = z.object({
  /** The group branch the base did not merge into. */
  branch: z.string().min(1).max(255),
  /** The conflicting paths (none when git named none). */
  paths: z
    .array(z.string().min(1).max(500))
    .max(GROUP_CONFLICT_PATHS_MAX)
    .default(() => []),
});
export type GroupConflict = z.infer<typeof GroupConflict>;
