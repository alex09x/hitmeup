/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The real `hmud serve` stops cleanly on SIGTERM (what `docker stop` and
// systemd send), not only on Ctrl-C (hitmeup-server tests/hmud_signals.rs).

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "../src/main.ts");

/** A port free now. */
function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() =>
        typeof a === "object" && a !== null ? ok(a.port) : fail(new Error("no port")),
      );
    });
  });
}

async function listening(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/healthz`);
    return true;
  } catch {
    return false;
  }
}

async function oneStartAndStop(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "hmud-signal-"));
  const port = await freePort();
  const child = Bun.spawn([process.execPath, MAIN, "serve"], {
    env: {
      ...process.env,
      HMUD_DATA_DIR: dir,
      HMUD_LISTEN: `127.0.0.1:${port}`,
      HMUD_PUBLIC_URL: `http://localhost:${port}`,
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    const up = Date.now();
    while (!(await listening(port))) {
      if (Date.now() - up > 20_000) throw new Error("hmud never listened");
      await Bun.sleep(50);
    }
    expect(child.pid).toBeGreaterThan(1);
    child.kill("SIGTERM");
    const ended = await Promise.race([child.exited, Bun.sleep(10_000).then(() => null)]);
    if (ended === null) throw new Error("hmud ignored SIGTERM");
    // A clean exit, not death by signal.
    expect([child.exitCode, child.signalCode]).toEqual([0, null]);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

test("SIGTERM stops hmud through the graceful path", async () => {
  // Several times: SIGTERM right after the port opens must never find the handler missing.
  for (let i = 0; i < 5; i++) await oneStartAndStop();
}, 120_000);
