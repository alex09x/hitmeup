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
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadLimits } from "../src/route-config.ts";

test("drain_timeout_minutes defaults to 10 and accepts integers from 1 to 1440", () => {
  const dir = join(import.meta.dir, `.tmp-drain-timeout-${process.pid}`);
  const write = (body: Record<string, unknown>) => {
    mkdirSync(join(dir, "worker"), { recursive: true });
    writeFileSync(join(dir, "worker", "routing.json"), JSON.stringify(body));
  };
  const limits = () => loadLimits(dir, () => undefined);
  try {
    write({});
    expect(limits().drainTimeoutMinutes).toBe(10);
    for (const value of [1, 1440]) {
      write({ drain_timeout_minutes: value });
      expect(limits().drainTimeoutMinutes).toBe(value);
    }
    for (const value of [0, 1441, 1.5]) {
      write({ drain_timeout_minutes: value });
      expect(limits).toThrow(/drain_timeout_minutes/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
