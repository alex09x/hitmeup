/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker run` against a server that is not up yet: the worker waits and
// signs in again without exiting; once the server answers it goes on past
// login. `--once` still fails with the error.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import { type Env, run } from "../src/index.ts";
import { runWorker } from "../src/worker-schedule.ts";
import { newMachine, saveMachine } from "../src/worker-state.ts";

/** A port nothing listens on. */
function closedPort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port as number;
  s.stop(true);
  return port;
}

function setup(port: number) {
  const config = join(mkdtempSync(join(tmpdir(), "hmu-unreach-")), "config");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const m = newMachine(`http://127.0.0.1:${port}`, "box", null);
  m.server_id = "S";
  m.worker_id = "W1";
  saveMachine(config, m);
  const out: string[] = [];
  const sleeps: number[] = [];
  let onSleep: (n: number) => void = () => {};
  const env: Env = {
    configDir: config,
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    write: () => {},
    var: (k) => (k === "HMU_WORKER_ANY_OS" ? "1" : undefined),
    openUrl: () => false,
    sleep: async (ms) => {
      sleeps.push(ms);
      onSleep(sleeps.length);
      await Bun.sleep(1);
    },
    hostname: "box",
    prompt: () => undefined,
    now: () => Date.now(),
  };
  const hook = (f: (n: number) => void) => {
    onSleep = f;
  };
  return { env, out, sleeps, onSleep: hook };
}

test("worker run waits for a server that is not up, then goes past login", async () => {
  const port = closedPort();
  const t = setup(port);
  const stop = new Stop(false);
  let server: ReturnType<typeof Bun.serve> | undefined;
  let signedIn = false;
  t.onSleep((n) => {
    if (n !== 3 || server !== undefined) return;
    server = Bun.serve({
      port,
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/challenge"))
          return Response.json({ server_id: "S", challenge: "c", nonce: "n" });
        if (path.endsWith("/session")) {
          signedIn = true;
          stop.trigger();
          return Response.json({ token: "secret-token-value" });
        }
        return Response.json({ error: { code: "x", message: "no" } }, { status: 404 });
      },
    });
  });
  try {
    await runWorker(t.env, false, false, stop);
  } finally {
    server?.stop(true);
  }
  // c1: it did not exit, and retried login after the wait.
  expect(t.sleeps.filter((ms) => ms === 5000).length).toBeGreaterThanOrEqual(3);
  // c2: the server came up and the same loop signed in.
  expect(signedIn).toBe(true);
  // c3: one clear line, not one per retry.
  const said = t.out.join("");
  const lines = said.split("\n").filter((l) => l.includes("not reachable"));
  expect(lines).toEqual([
    "the server is not reachable; the worker is waiting and will try again every 5 seconds",
  ]);
  // c5: no address and no token in the output.
  expect(said).not.toContain("secret-token-value");
  expect(said).not.toContain(String(port));
});

test("worker run --once still fails with the error", async () => {
  const t = setup(closedPort());
  const code = await run(["worker", "run", "--once"], t.env);
  expect(code).not.toBe(0);
  expect(t.sleeps).toEqual([]);
  expect(t.out.join("")).not.toContain("will try again");
});
