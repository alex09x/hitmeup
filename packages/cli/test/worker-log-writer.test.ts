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
import { mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = join(import.meta.dir, "fixtures/worker-log-child.ts");
const main = join(import.meta.dir, "../src/main.ts");
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out waiting for writer");
}
const contents = async (path: string) => readFile(path, "utf8").catch(() => "");

test("writer drains both streams, reopens after rotation, and appends on restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hmu-writer-"));
  const log = join(dir, "worker.log");
  const old = join(dir, "old.log");
  const children: ReturnType<typeof Bun.spawn>[] = [];
  try {
    for (const id of ["first", "second"]) {
      const writer = Bun.spawn(
        [
          process.execPath,
          main,
          "worker",
          "service",
          "write-log",
          log,
          process.execPath,
          fixture,
          id,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      children.push(writer);
      await until(async () => (await contents(log)).includes(`${id}-err-0\n`));
      if (id === "first") {
        await rename(log, old);
        writer.kill("SIGUSR1");
        await until(async () =>
          stat(log).then(
            () => true,
            () => false,
          ),
        );
      }
      writer.kill("SIGTERM");
      expect(await writer.exited).toBe(0);
    }
    const before = await contents(old);
    const after = await contents(log);
    expect(before).toContain("first-out-0\n");
    expect(after).toContain("first-out-2\n");
    const lines = (before + after).trim().split("\n");
    for (const id of ["first", "second"]) {
      for (const n of [0, 2]) {
        for (const stream of ["out", "err"]) {
          expect(lines.filter((line) => line === `${id}-${stream}-${n}`)).toHaveLength(1);
        }
      }
    }
    expect(lines).toHaveLength(8);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
    await rm(dir, { recursive: true, force: true });
  }
});
