/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The advertised polling delay and the envelope cap (hitmeup-server
// tests/limits_and_polling.rs).

import { expect, test } from "bun:test";
import { ENVELOPE_BYTES } from "@hitmeup/proto";
import { decide, expectError, post, startLogin, type TestServer, testServer } from "./support.ts";

type Json = Record<string, unknown>;

/** Poll once: the status, the error code (or "") and the advertised delay in seconds. */
async function poll(srv: TestServer, dc: string): Promise<[number, string, number]> {
  const r = await post(srv, "/v1/auth/device/token", { device_code: dc });
  const v = (await r.json()) as { error?: Json };
  return [r.status, String(v.error?.code ?? ""), Number(v.error?.retry_after_s ?? 0)];
}

test("following the advertised delay always makes progress", async () => {
  const srv = testServer();
  const acc = srv.createAccount("alex");
  const b = srv.browserLogin(acc.id, "full");
  const [dc, uc] = await startLogin(srv);
  let [, code, wait] = await poll(srv, dc);
  expect([code, wait]).toEqual(["auth.pending", 5]);
  // Two impatient polls: each grows the interval and says so.
  [, code, wait] = await poll(srv, dc);
  expect([code, wait]).toEqual(["auth.slow_down", 10]);
  [, code, wait] = await poll(srv, dc);
  expect([code, wait]).toEqual(["auth.slow_down", 15]);
  // A client that waits exactly the advertised delay is never slowed down.
  for (let i = 0; i < 4; i++) {
    srv.clock.advance(wait * 1000);
    [, code, wait] = await poll(srv, dc);
    expect([code, wait]).toEqual(["auth.pending", 15]);
  }
  expect((await decide(srv, b, uc, "approve")).status).toBe(204);
  srv.clock.advance(wait * 1000);
  expect((await poll(srv, dc))[0]).toBe(200);
});

/** A `/v1/auth/device` body of exactly `len` bytes. */
function bodyOfLen(len: number): string {
  const base = JSON.stringify({ client: "hmu/0.1.0", device_name: "laptop", pad: "" });
  const s = JSON.stringify({
    client: "hmu/0.1.0",
    device_name: "laptop",
    pad: "a".repeat(len - base.length),
  });
  expect(s.length).toBe(len);
  return s;
}

const device = (srv: TestServer, body: BodyInit, headers: Record<string, string> = {}) =>
  srv.send("/v1/auth/device", {
    method: "POST",
    headers: { "Hmu-Version": "1", "Content-Type": "application/json", ...headers },
    body,
  });

test("the envelope cap is one envelope", async () => {
  const srv = testServer();
  expect((await device(srv, bodyOfLen(ENVELOPE_BYTES))).status).toBe(200);
  await expectError(await device(srv, bodyOfLen(ENVELOPE_BYTES + 1)), 413, "limits.envelope");
});

test("the envelope cap applies to chunked bodies, which are read only up to it", async () => {
  const srv = testServer();
  const bytes = new TextEncoder().encode(bodyOfLen(ENVELOPE_BYTES + 1));
  let sent = 0;
  let cancelled = false;
  // A body of unknown length, in 8 KiB chunks, and endless after the envelope.
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      const at = sent;
      sent += 8192;
      ctl.enqueue(at < bytes.length ? bytes.subarray(at, at + 8192) : new Uint8Array(8192));
    },
    cancel() {
      cancelled = true;
    },
  });
  const r = await srv.send("/v1/auth/device", {
    method: "POST",
    headers: { "Hmu-Version": "1", "Content-Type": "application/json" },
    body,
    duplex: "half",
  } as RequestInit);
  await expectError(r, 413, "limits.envelope");
  expect(cancelled).toBe(true);
  expect(sent).toBeLessThan(ENVELOPE_BYTES + 64 * 1024);
});
