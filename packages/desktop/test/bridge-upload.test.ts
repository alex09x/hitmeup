/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Uploading against a real server (crates/hitmeup-desktop tests/bridge_upload.rs,
// the Interactions board): a file is read, sent and arrives under its hash,
// which then downloads as the same bytes; a file changed since it was chosen
// is refused unsent; reads are bounded, a busy server is an interruption with
// its wait, Cancel ends an upload with nothing more said; a FIFO is refused
// without waiting.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { session } from "@hitmeup/desktop-core";
import type { State } from "@hitmeup/desktop-core/src/attach.ts";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import { TestProxy } from "./proxy.ts";
import { bridgeOf, desktopOf } from "./server-support.ts";

setDefaultTimeout(60_000);
const srv = startTestHmud();
afterAll(() => srv.stop());
let seq = 0;
const fresh = () => {
  seq += 1;
  return desktopOf(srv, `up${seq}`, `upload${seq}`);
};

/** The states of `file` until it arrives, is refused or interrupted. */
async function untilDone(
  event: ReturnType<typeof bridgeOf>["event"],
  file: number,
): Promise<State[]> {
  const seen: State[] = [];
  await event((e) => {
    if (e.e !== "upload" || e.file !== file) return undefined;
    const st = e.state as State;
    seen.push(st);
    return st.kind === "arrived" || st.kind === "refused" || st.kind === "interrupted"
      ? true
      : undefined;
  });
  return seen;
}

test("a file arrives under its hash", async () => {
  const d = await fresh();
  const content = new Uint8Array(700_000).map((_, i) => i % 251);
  const path = join(d.dir, "arm64-813.log");
  writeFileSync(path, content);
  const { b, event } = bridgeOf(d.s, d.dir);
  try {
    b.handle({ c: "upload", project: d.pid, file: 1, path, size: content.length });
    const seen = await untilDone(event, 1);
    expect(seen[0]).toEqual({ kind: "reading" });
    expect(seen).toContainEqual({ kind: "sending", sent: 0 });
    const last = seen.at(-1);
    if (last?.kind !== "arrived") throw new Error(JSON.stringify(seen));
    const back = await session.clientOf(d.s).downloadBlob(d.pid, last.sha256, 1 << 20);
    expect(new Uint8Array(back)).toEqual(content);
    // Chosen at another size: refused, nothing sent.
    b.handle({ c: "upload", project: d.pid, file: 2, path, size: 5 });
    const again = (await untilDone(event, 2)).at(-1);
    expect(again?.kind === "refused" && again.why).toContain("changed");
  } finally {
    b.close();
  }
});

test("reads are bounded, busy is retryable and cancel ends it", async () => {
  const d = await fresh();
  const proxy = new TestProxy(srv.url);
  const { b, event, seen } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    // Grown past the limit since chosen: refused, never read whole.
    const big = join(d.dir, "grown.log");
    writeFileSync(big, "");
    truncateSync(big, 51 * 1024 * 1024);
    b.handle({ c: "upload", project: d.pid, file: 1, path: big, size: 10 });
    const one = (await untilDone(event, 1)).at(-1);
    expect(one?.kind === "refused" && one.why).toContain("over the 50 MiB");
    // Not a plain file.
    b.handle({ c: "upload", project: d.pid, file: 2, path: d.dir, size: 0 });
    const two = (await untilDone(event, 2)).at(-1);
    expect(two?.kind === "refused" && two.why).toContain("not a plain file");
    // The server busy: interrupted, with its wait (Retry may help).
    const small = join(d.dir, "a.log");
    writeFileSync(small, "hello");
    proxy.refuse("/blobs/", 503, "unavailable", 5);
    b.handle({ c: "upload", project: d.pid, file: 3, path: small, size: 5 });
    const three = (await untilDone(event, 3)).at(-1);
    expect(three?.kind === "interrupted" && three.why).toContain("busy");
    expect(three?.kind === "interrupted" && three.why).toContain("5 s");
    proxy.allow();
    // Cancelled at once: nothing more is said of it.
    proxy.delay("/blobs/", 800);
    b.handle({ c: "upload", project: d.pid, file: 4, path: small, size: 5 });
    b.handle({ c: "cancel_upload", file: 4 });
    await new Promise((r) => setTimeout(r, 1_500));
    const late = seen.filter(
      (e) =>
        e.e === "upload" &&
        e.file === 4 &&
        ["arrived", "refused"].includes((e.state as State).kind),
    );
    expect(late).toEqual([]);
  } finally {
    b.close();
    proxy.stop();
  }
});

test("a FIFO is refused without waiting", async () => {
  const d = await fresh();
  const fifo = join(d.dir, "pipe.log");
  expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
  const { b, event } = bridgeOf(d.s, d.dir);
  try {
    for (const file of [1, 2, 3])
      b.handle({ c: "upload", project: d.pid, file, path: fifo, size: 0 });
    // All three refused (their events in any order).
    const refused = new Set<number>();
    await event((e) => {
      if (e.e === "upload" && (e.state as State).kind === "refused") {
        expect((e.state as { why: string }).why).toContain("not a plain file");
        refused.add(e.file);
      }
      return refused.size === 3 ? true : undefined;
    });
  } finally {
    b.close();
  }
});
