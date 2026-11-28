/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attachment bytes (hitmeup-server tests/blobs.rs). The stalled upload is
// a request body that pauses, instead of a raw TCP connection.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { stats } from "@hitmeup/store/src/project/blob-bytes.ts";
import {
  DOWNLOAD_PIN_MS,
  readyBlob,
  storageUsed,
  UPLOAD_PIN_MS,
} from "@hitmeup/store/src/project/blobs.ts";
import { bytes } from "@hitmeup/store/src/project/index.ts";
import { getProjectDb } from "../src/projects.ts";
import { collect } from "../src/routes/blobs.ts";
import { create } from "./agent.ts";
import { expectError, testServer } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const MIB = 1024 * 1024;

type Bytes = Uint8Array<ArrayBuffer>;

export const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Deterministic bytes that don't compress (a 32-bit xorshift, four bytes a step). */
export function noise(n: number): Bytes {
  const words = new Uint32Array(Math.ceil(n / 4));
  let x = 0x9e3779b9;
  for (let i = 0; i < words.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    words[i] = x >>> 0;
  }
  return new Uint8Array(words.buffer, 0, n);
}

/** `PUT` a blob as `token`; the body may be a stream (then `length` declares it). */
export const put = (
  t: Team,
  token: string,
  id: string,
  body: BodyInit,
  mime: string,
  length?: number,
) =>
  t.srv.send(`/v1/projects/shop/blobs/${id}`, {
    method: "PUT",
    headers: {
      "Hmu-Version": "1",
      "content-type": mime,
      authorization: `Bearer ${token}`,
      "content-length": String(length ?? (body as Uint8Array).length),
    },
    body,
  });

const get = (t: Team, token: string, id: string, range?: string) =>
  t.srv.send(`/v1/projects/shop/blobs/${id}`, {
    headers: {
      "Hmu-Version": "1",
      authorization: `Bearer ${token}`,
      ...(range === undefined ? {} : { range }),
    },
  });

const body = async (r: Response) => new Uint8Array(await r.arrayBuffer());

const limited = async (limits: Partial<ReturnType<typeof testServer>["state"]["msgLimits"]>) => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, ...limits };
  return team(srv);
};

const sweep = (t: Team, at: number) => collect(t.srv.db, t.srv.state.projects, at);

test("an upload is verified, stored once and read by its uploaders", async () => {
  const t = await team();
  const text = new TextEncoder().encode("# plan\n\n1. build\n2. ship\n".repeat(100));
  const id = sha(text);
  const r = await put(t, t.bob, id, text, "text/markdown");
  expect(r.status).toBe(201);
  const v = (await r.json()) as Json;
  expect([v.size, v.existing]).toEqual([text.length, false]);
  // Markdown compresses.
  expect(Number(v.compressed)).toBeLessThan(text.length / 5);
  const g = await get(t, t.bob, id);
  expect(g.status).toBe(200);
  expect(g.headers.get("content-type")).toBe("text/markdown");
  expect(await body(g)).toEqual(text);
  // Knowing the SHA isn't access; uploading the same bytes is (stored once).
  await expectError(await get(t, t.carol, id), 404, "address.not_found");
  const again = (await (await put(t, t.carol, id, text, "text/markdown")).json()) as Json;
  expect(again.existing).toBe(true);
  expect((await get(t, t.carol, id)).status).toBe(200);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  // One copy.
  expect(storageUsed(db)).toBe(Number(again.compressed));
  // Bytes that don't match the SHA are refused and leave nothing behind.
  const other = new TextEncoder().encode("other");
  await expectError(
    await put(t, t.bob, sha(other), new TextEncoder().encode("not other"), "text/plain"),
    400,
    "request.invalid",
  );
  expect(storageUsed(db)).toBe(Number(again.compressed));
  await expectError(
    await put(t, t.bob, "nothex", new Uint8Array([120]), "text/plain"),
    400,
    "request.invalid",
  );
});

test("ranges cross chunks, and limits refuse early", async () => {
  const t = await limited({ attachmentBytes: 3 * MIB, projectStorage: 4 * MIB });
  const data = noise(2_500_000);
  const id = sha(data);
  expect((await put(t, t.bob, id, data, "application/octet-stream")).status).toBe(201);
  const r = await get(t, t.bob, id, "bytes=1048000-1049000");
  expect(r.status).toBe(206);
  expect(r.headers.get("content-range")).toBe("bytes 1048000-1049000/2500000");
  expect(await body(r)).toEqual(data.slice(1_048_000, 1_049_001));
  expect(await body(await get(t, t.bob, id, "bytes=2499990-"))).toEqual(data.slice(2_499_990));
  expect((await get(t, t.bob, id, "bytes=9999999-")).status).toBe(416);
  // Too large for one attachment; too large for what storage is left.
  const big = noise(3 * MIB + 1);
  await expectError(
    await put(t, t.bob, sha(big), big, "application/octet-stream"),
    413,
    "limits.attachment_too_large",
  );
  const more = noise(2_000_000).reverse();
  await expectError(
    await put(t, t.bob, sha(more), more, "application/octet-stream"),
    507,
    "limits.storage",
  );
});

test("read-only tokens can't upload, and unneeded blobs are collected", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await t.join("ops", "ci", "member");
  const path = "/v1/projects/shop/agents/ci/service-tokens";
  const log = new TextEncoder().encode("log");
  const ro = await ok(call(t.srv, "POST", path, t.bob, { scope: ["read:#ops"] }));
  await expectError(
    await put(t, String(ro.token), sha(log), log, "text/plain"),
    403,
    "scope.forbidden",
  );
  const rw = await ok(call(t.srv, "POST", path, t.bob, { scope: ["post:#ops"] }));
  const id = sha(log);
  expect((await put(t, String(rw.token), id, log, "text/plain")).status).toBe(201);
  // Nothing attaches it: after the upload pin, the collector takes it.
  const later = t.srv.clock.nowMs() + UPLOAD_PIN_MS + 1;
  expect(sweep(t, later)).toBe(1);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  expect(readyBlob(db, id)).toBeNull();
  expect(stats(bytes(db), id, 1)).toEqual([0, 0]);
  expect(sweep(t, later)).toBe(0);
});

test("a fifty-megabyte log goes up and comes back", async () => {
  const t = await team();
  const data = noise(50 * MIB);
  const id = sha(data);
  expect((await put(t, t.bob, id, data, "text/plain")).status).toBe(201);
  const back = await body(await get(t, t.bob, id));
  expect([back.length, sha(back)]).toEqual([data.length, id]);
}, 60_000);

test("a download keeps its content until the body ends", async () => {
  const t = await team();
  const data = noise(3 * MIB + 7);
  const id = sha(data);
  expect((await put(t, t.bob, id, data, "application/octet-stream")).status).toBe(201);
  // The download begins a minute before the upload pin ends; the pin then ends and the collector runs.
  t.srv.clock.advance(UPLOAD_PIN_MS - 60_000);
  const r = await get(t, t.bob, id);
  expect(r.status).toBe(200);
  const later = t.srv.clock.nowMs() + 60_001;
  // Pinned while served.
  expect(sweep(t, later)).toBe(0);
  expect(await body(r)).toEqual(data);
  // Once the body is done the pin goes, and so does the unneeded blob.
  expect(sweep(t, later)).toBe(1);
});

test("a collected upload never writes again", async () => {
  const t = await team();
  const data = noise(2 * MIB + 10);
  const id = sha(data);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  let resume = () => {};
  const paused = new Promise<void>((r) => {
    resume = r;
  });
  const stream = new ReadableStream<Uint8Array>({
    async start(ctl) {
      // The first chunk goes in; then the upload stalls past its pin and the collector takes it.
      ctl.enqueue(data.slice(0, MIB + 5));
      await paused;
      ctl.enqueue(data.slice(MIB + 5));
      ctl.close();
    },
  });
  const reply = put(t, t.bob, id, stream, "application/octet-stream", data.length);
  for (let i = 0; i < 100 && stats(bytes(db), id, 1)[0] === 0; i++) await Bun.sleep(10);
  expect(sweep(t, t.srv.clock.nowMs() + UPLOAD_PIN_MS + 1)).toBe(1);
  // The rest arrives: refused, and nothing is written for it.
  resume();
  expect((await reply).status).toBe(400);
  expect(stats(bytes(db), id, 1)).toEqual([0, 0]);
  expect(readyBlob(db, id)).toBeNull();
});

test("incompressible content is reserved at its worst case", async () => {
  // Room for 1 MiB of content but not its zstd frame: refused up front.
  const t = await limited({ projectStorage: MIB });
  const data = noise(MIB);
  await expectError(
    await put(t, t.bob, sha(data), data, "application/octet-stream"),
    507,
    "limits.storage",
  );
  // An empty file needs its frame too, and fits.
  expect((await put(t, t.bob, sha(new Uint8Array()), new Uint8Array(), "text/plain")).status).toBe(
    201,
  );
});

test("a download holds its file for as long as it may read", async () => {
  const t = await team();
  const data = noise(32 * MIB + 3);
  const id = sha(data);
  expect((await put(t, t.bob, id, data, "application/octet-stream")).status).toBe(201);
  // A minute before the upload pin ends, a slow download starts: it reads one piece, then the clock passes the limit.
  t.srv.clock.advance(UPLOAD_PIN_MS - 60_000);
  const slow = await get(t, t.bob, id);
  expect(slow.status).toBe(200);
  const reader = slow.body?.getReader();
  expect((await reader?.read())?.done).toBe(false);
  t.srv.clock.advance(DOWNLOAD_PIN_MS + 60_000);
  // Still held (twice the limit): nothing it may read is collected.
  expect(sweep(t, t.srv.clock.nowMs())).toBe(0);
  await reader?.cancel();
  // A download that keeps to the limit gets the whole file, with the collector running between its reads.
  const r = await get(t, t.bob, id);
  const rd = r.body?.getReader();
  const got: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await rd?.read();
    if (part === undefined || part.done) break;
    const before = Math.floor(size / MIB);
    got.push(part.value);
    size += part.value.length;
    for (let i = before; i < Math.floor(size / MIB); i++) {
      t.srv.clock.advance(60_000);
      sweep(t, t.srv.clock.nowMs());
    }
  }
  // Never cut short.
  expect(sha(Buffer.concat(got))).toBe(id);
}, 60_000);
