/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { limitsBlocked, loadLimits } from "../src/route-config.ts";

for (const volume of ["worktrees", "state", "system"] as const) {
  test(`the worker blocks only until the ${volume} filesystem has enough free space`, () => {
    const worktrees = mkdtempSync(join(tmpdir(), "hmu-floor-"));
    try {
      const state = join(worktrees, "state");
      const paths = { worktrees, state, system: "/" };
      const env = () => undefined;
      const limits = { ...loadLimits(join(worktrees, "config"), env), worktrees };
      let free = limits.floorBytes - 1;
      const probe = (p: string) => (p === paths[volume] ? free : limits.floorBytes);
      expect(limitsBlocked(limits, state, env, probe)).toContain(`on the ${volume} volume`);
      free = limits.floorBytes;
      expect(limitsBlocked(limits, state, env, probe)).toBeUndefined();
    } finally {
      rmSync(worktrees, { recursive: true, force: true });
    }
  });
}
