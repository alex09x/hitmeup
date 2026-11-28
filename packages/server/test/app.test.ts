/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The router frame: the health check, an unknown route, and how errors
// leave (hitmeup-server error.rs): store rules as their API codes, a delay
// as Retry-After, anything else as `server.internal` with nothing of its cause.

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import { openServer } from "@hitmeup/store/src/server/index.ts";
import { router } from "../src/app.ts";
import { manualClock } from "../src/clock.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { errorResponse, fromStore, toApi } from "../src/errors.ts";
import { newState } from "../src/state.ts";

function app() {
  const data = mkdtempSync(join(tmpdir(), "hmud-app-"));
  const db = openServer(join(data, "server.db"));
  return router(
    newState({ ...DEFAULT_CONFIG, egress_allow: [], data_dir: data }, db, manualClock(1_000)),
  );
}

test("the health check and an unknown route", async () => {
  const a = app();
  const ok = await a.request("/healthz");
  expect([ok.status, await ok.text()]).toEqual([200, "ok"]);
  const none = await a.request("/nope");
  expect([none.status, await none.text()]).toEqual([404, ""]);
});

test("store rules leave as their API codes", async () => {
  const code = (e: StoreError) => fromStore(e).code;
  expect(code(new StoreError({ kind: "name_taken" }))).toBe("name.taken");
  expect(code(new StoreError({ kind: "forbidden" }))).toBe("scope.forbidden");
  expect(code(new StoreError({ kind: "work_rule", message: "no" }))).toBe("work.move_refused");
  expect(code(new StoreError({ kind: "run_gone" }))).toBe("work.run_gone");
  expect(code(new StoreError({ kind: "last_owner" }))).toBe("scope.last_owner");
  expect(code(new StoreError({ kind: "device_revoked" }))).toBe("auth.device_revoked");
  const stale = fromStore(new StoreError({ kind: "stale", rev: 3 }));
  expect([stale.code, stale.refetch, stale.message.includes("revision 3")]).toEqual([
    "work.stale",
    true,
    true,
  ]);
  // No names of the Tickets it waits for.
  expect(fromStore(new StoreError({ kind: "blocked", by: "site#1" })).message).not.toContain(
    "site#1",
  );
  const rate = errorResponse(
    fromStore(new StoreError({ kind: "rate_limited", retry_after_ms: 1_001 })),
  );
  expect([rate.status, rate.headers.get("retry-after")]).toEqual([429, "2"]);
  const body = (await rate.json()) as { error: { code: string; retry_after_s: number } };
  expect([body.error.code, body.error.retry_after_s]).toEqual(["rate_limit.agent", 2]);
});

test("anything else is server.internal, and its cause stays in the log", async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const e = toApi(new StoreError({ kind: "sqlite", message: "disk I/O error at /secret/path" }));
    expect(e.code).toBe("server.internal");
    expect(JSON.stringify(e.toJSON())).not.toContain("/secret/path");
    expect(toApi(new Error("boom")).code).toBe("server.internal");
    const kept = new ApiError("request.invalid", "bad");
    expect(toApi(kept)).toBe(kept);
  } finally {
    console.error = quiet;
  }
});
