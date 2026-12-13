/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { LOG_KEEP_ARCHIVES, LOG_MAX_BYTES, openRotatingLog } from "../src/worker-log-rotate.ts";

let dir: string;
let log: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "hmu-rotate-"));
  log = join(dir, "worker.log");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const enc = new TextEncoder();
const record = (n: number) => enc.encode(`record-${String(n).padStart(4, "0")}\n`); // 12 bytes
const archives = async () => (await readdir(dir)).filter((f) => f.endsWith(".gz")).sort();
const unpack = async (f: string) => gunzipSync(await readFile(join(dir, f))).toString();
const lines = (text: string) => text.split("\n").filter(Boolean);

test("defaults are 10 MiB and 14 archives", () => {
  expect(LOG_MAX_BYTES).toBe(10 * 1024 * 1024);
  expect(LOG_KEEP_ARCHIVES).toBe(14);
});

test("size limit: writes after the threshold go to a new active worker.log", async () => {
  const t = Date.UTC(2030, 0, 1, 12);
  const w = openRotatingLog(log, { maxBytes: 36, now: () => t });
  for (let n = 0; n < 4; n++) w.write(record(n)); // 48 bytes: rotates before record 3
  expect(await archives()).toHaveLength(1);
  expect(lines(await readFile(log, "utf8"))).toEqual(["record-0003"]);
  w.close();
  expect(lines(await unpack((await archives())[0]!))).toEqual(
    [0, 1, 2].map((n) => `record-000${n}`),
  );
  expect((await readdir(dir)).sort()).toEqual([(await archives())[0]!, "worker.log"].sort());
});

test("day boundary: the next record after UTC midnight goes to a new log", async () => {
  let t = Date.UTC(2030, 0, 1, 23, 59, 59);
  const w = openRotatingLog(log, { maxBytes: 1 << 20, now: () => t });
  w.write(record(0));
  w.write(record(1));
  expect(await archives()).toHaveLength(0);
  t = Date.UTC(2030, 0, 2, 0, 0, 0);
  w.write(record(2));
  w.close();
  expect(await archives()).toHaveLength(1);
  expect(lines(await readFile(log, "utf8"))).toEqual(["record-0002"]);
  expect(lines(await unpack((await archives())[0]!))).toEqual(["record-0000", "record-0001"]);
});

test("every record exactly once across rotation and an orderly restart", async () => {
  let t = Date.now();
  const now = () => t++;
  let w = openRotatingLog(log, { maxBytes: 40, keep: 100, now });
  for (let n = 0; n < 30; n++) {
    if (n === 11 || n === 22) {
      w.close();
      w = openRotatingLog(log, { maxBytes: 40, keep: 100, now });
    }
    w.write(record(n));
  }
  w.close();
  const found: string[] = [];
  for (const f of await archives()) found.push(...lines(await unpack(f)));
  found.push(...lines(await readFile(log, "utf8")));
  expect(found.sort()).toEqual(
    Array.from({ length: 30 }, (_, n) => `record-${String(n).padStart(4, "0")}`),
  );
  expect((await archives()).length).toBeGreaterThan(5);
  expect((await readdir(dir)).filter((f) => !f.endsWith(".gz") && f !== "worker.log")).toEqual([]);
});

test("retention removes the oldest archives and keeps the newest", async () => {
  const t = Date.UTC(2030, 0, 1);
  const w = openRotatingLog(log, { maxBytes: 12, keep: 3, now: () => t });
  for (let n = 0; n < 10; n++) w.write(record(n)); // one record per file
  w.close();
  const kept = await archives();
  expect(kept).toHaveLength(3);
  const got: string[] = [];
  for (const f of kept) got.push(...lines(await unpack(f)));
  expect(got).toEqual(["record-0006", "record-0007", "record-0008"]);
  expect(lines(await readFile(log, "utf8"))).toEqual(["record-0009"]);
});
