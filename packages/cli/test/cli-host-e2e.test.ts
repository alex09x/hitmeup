/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu host`: hosted runs under the owner's policy, against a real server
// and a stub agent program (crates/hmu/tests/cli_host.rs and
// cli_host/policy.rs): the reply lands in the thread once, the run sees only
// the policy's environment, long answers are attached, slow runs are
// stopped, and the hourly budget holds messages back.

import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BODY_CHARS } from "@hitmeup/proto";
import { EXIT_OK } from "../src/index.ts";
import type { Harness } from "./harness.ts";
import { dm, hostOnce, jsonOf, keyOf, ok, shop } from "./hosting.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

/** The thread of `id`, as alex sees it: [sender, body, attachments]. */
async function thread(h: Harness, id: string): Promise<[string, string, number][]> {
  const v = jsonOf(await ok(h, ["-p", "shop", "--json", "thread", id]));
  return (v.items as Json[]).map((m) => [
    String((m.from as Json | undefined)?.name ?? ""),
    String(m.body ?? ""),
    Array.isArray(m.attachments) ? m.attachments.length : 0,
  ]);
}

/** A stub agent: prints what it was given and its environment; `mode` changes it. */
function stub(dir: string, mode: string): string {
  const bin = join(dir, `agent-${mode}`);
  const bodies: Record<string, string> = {
    long: "i=0; while [ $i -lt 800 ]; do printf 'line %s of a long answer\\n' $i; i=$((i+1)); done",
    slow: "sleep 5; echo late",
  };
  const body =
    bodies[mode] ??
    "test -d \"$HOME\" && printf 'home available; '; printf '%s' \"$1\" | grep -o 'what is 2+2' | head -1";
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** A stub that records each run in `runs.log`, then answers after `secs`. */
function countingStub(dir: string, secs: number): string {
  const bin = join(dir, "agent-counting");
  writeFileSync(
    bin,
    `#!/bin/sh\necho run >> '${join(dir, "runs.log")}'\nsleep ${secs}\necho done\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

/** The owner's local policy for shop/builder's current id. */
function policy(h: Harness, v: Json): void {
  const dir = join(h.configDir(), "host", "shop");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "builder.json"), JSON.stringify({ ...v, agent_id: keyOf(h).agent_id }));
}

const HOST = ["--as", "shop/builder", "host", "--once"];

test("a hosted run answers once with the signed-in home", async () => {
  const h = await shop();
  // Nothing runs without the owner's policy.
  expect((await hostOnce(h))[0]).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("no host policy");
  policy(h, { command: [stub(h.dir, "echo")], cwd: h.dir, env: ["PATH"] });
  const id = await dm(h, "what is 2+2?");
  const [code, out] = await hostOnce(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain(`answered ${id} from @alex`);
  const t = await thread(h, id);
  expect(t.length).toBe(2);
  // The local program needs its signed-in home.
  expect([t[1]?.[0], t[1]?.[1]]).toEqual(["builder", "home available; what is 2+2"]);
  // Handled once: acked, nothing more to do, no second reply.
  expect((await hostOnce(h))[0]).toBe(EXIT_OK);
  expect((await thread(h, id)).length).toBe(2);
});

test("long answers are attached and slow runs are stopped", async () => {
  const h = await shop();
  policy(h, { command: [stub(h.dir, "long")], cwd: h.dir });
  const id = await dm(h, "write a lot");
  expect((await hostOnce(h))[0]).toBe(EXIT_OK);
  const t = await thread(h, id);
  const [, body, files] = t[1] ?? ["", "", 0];
  expect(body.endsWith("(full answer attached)")).toBe(true);
  expect([...body].length).toBeLessThanOrEqual(BODY_CHARS);
  expect(files).toBe(1);
  policy(h, { command: [stub(h.dir, "slow")], cwd: h.dir, timeout_s: 1 });
  const slow = await dm(h, "take your time");
  expect((await hostOnce(h))[0]).toBe(EXIT_OK);
  expect((await thread(h, slow))[1]?.[1]).toBe(
    "hosted run: the run took longer than 1 s and was stopped",
  );
});

test("the budget and the wake policy hold messages back", async () => {
  const h = await shop();
  policy(h, { command: [stub(h.dir, "echo")], cwd: h.dir, runs_per_hour: 1 });
  const first = await dm(h, "what is 2+2?");
  expect((await hostOnce(h))[0]).toBe(EXIT_OK);
  const second = await dm(h, "what is 2+2 again?");
  const [code, out] = await hostOnce(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("runs in the last hour");
  expect((await thread(h, first)).length).toBe(2);
  // Over budget: it waits.
  expect((await thread(h, second)).length).toBe(1);
  // An hour later it runs; unless the wake policy admits nobody.
  await ok(h, ["--as", "shop/builder", "wake-policy", "--nobody"]);
  h.clock.advance(3_600_001);
  expect((await hostOnce(h))[0]).toBe(EXIT_OK);
  // Not admitted: never run.
  expect((await thread(h, second)).length).toBe(1);
});

test("a message another session holds never blocks the rest", async () => {
  const h = await shop();
  policy(h, { command: [stub(h.dir, "echo")], cwd: h.dir });
  const first = await dm(h, "what is 2+2? (held elsewhere)");
  const second = await dm(h, "what is 2+2? (free)");
  // Session 1 takes the first; then a second session becomes the cached
  // one, so the host runs as session 2 and can't take the first.
  await ok(h, ["--as", "shop/builder", "take", first]);
  await ok(h, ["--as", "shop/builder", "session", "start"]);
  const [code, out] = await hostOnce(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain(`answered ${second}`);
  // Left to the session that holds it.
  expect((await thread(h, first)).length).toBe(1);
  expect((await thread(h, second)).length).toBe(2);
});

test("the oldest message is answered first", async () => {
  const h = await shop();
  policy(h, { command: [stub(h.dir, "echo")], cwd: h.dir });
  const older = await dm(h, "what is 2+2? (older)");
  const newer = await dm(h, "what is 2+2? (newer)");
  expect((await hostOnce(h))[1]).toContain(`answered ${older}`);
  expect((await thread(h, newer)).length).toBe(1);
});

test("a held newest message never blocks either", async () => {
  const h = await shop();
  policy(h, { command: [stub(h.dir, "echo")], cwd: h.dir });
  const older = await dm(h, "what is 2+2? (free)");
  const newer = await dm(h, "what is 2+2? (held elsewhere)");
  await ok(h, ["--as", "shop/builder", "take", newer]);
  await ok(h, ["--as", "shop/builder", "session", "start"]);
  // Twice: the free one, then nothing it can take (the run ends).
  for (let i = 0; i < 2; i++) expect((await hostOnce(h))[0]).toBe(EXIT_OK);
  expect((await thread(h, older)).length).toBe(2);
  expect((await thread(h, newer)).length).toBe(1);
});

test("two hosts at once run a message once", async () => {
  // Each host has a session of its own: one run, before either acks.
  const h = await shop();
  policy(h, { command: [countingStub(h.dir, 1)], cwd: h.dir });
  const id = await dm(h, "what is 2+2?");
  const [a, b] = await Promise.all([h.run(HOST), h.run(HOST)]);
  expect([a, b]).toEqual([EXIT_OK, EXIT_OK]);
  expect(h.out.take().split("answered").length - 1).toBe(1);
  const runs = readFileSync(join(h.dir, "runs.log"), "utf8").trim().split("\n");
  expect(runs.length).toBe(1);
  expect((await thread(h, id)).length).toBe(2);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a run that loses its lease is stopped, with the tools it started", async () => {
  // The lease is renewed while a run lasts; once it can't be (the owner
  // pauses the agent, which ends its sessions), the run and its tools stop
  // and nothing is posted.
  const h = await shop();
  const pidfile = join(h.dir, "tool.pid");
  const bin = join(h.dir, "agent-tool");
  writeFileSync(bin, `#!/bin/sh\nsleep 300 &\necho $! > '${pidfile}'\nwait\n`);
  chmodSync(bin, 0o755);
  policy(h, { command: [bin], cwd: h.dir, timeout_s: 120 });
  const id = await dm(h, "start the tool");
  const t = Date.now();
  const host = h.run(HOST, { ...h.vars, HMU_HOST_RENEW_MS: "200" });
  while (!existsSync(pidfile)) await Bun.sleep(50);
  await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
  expect(await host).toBe(EXIT_OK);
  expect(Date.now() - t).toBeLessThan(30_000);
  expect(h.out.take()).toContain("the lease was lost");
  expect((await thread(h, id)).length).toBe(1);
  const pid = Number(readFileSync(pidfile, "utf8").trim());
  let gone = false;
  for (let i = 0; i < 50 && !gone; i++) {
    gone = !alive(pid);
    if (!gone) await Bun.sleep(20);
  }
  expect(gone).toBe(true);
});

test("a policy is for one agent only; the old flat name is not read", async () => {
  const h = await shop();
  const flat = join(h.configDir(), "host");
  mkdirSync(join(flat, "shop"), { recursive: true });
  writeFileSync(join(flat, "shop-builder.json"), JSON.stringify({ command: ["echo"], cwd: h.dir }));
  expect((await hostOnce(h))[0]).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("no host policy");
  writeFileSync(
    join(flat, "shop", "builder.json"),
    JSON.stringify({ agent_id: "01OTHERAGENT", command: ["echo"], cwd: h.dir }),
  );
  expect((await hostOnce(h))[0]).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("not this one");
});

test("a long run keeps its session and lease", async () => {
  // A run longer than a session token (15 min): the session is renewed in
  // time and the lease held, so the answer is posted. The server clock runs
  // 100x faster than real time here.
  const h = await shop();
  policy(h, { command: [countingStub(h.dir, 10)], cwd: h.dir, timeout_s: 120 });
  const id = await dm(h, "a long job");
  // The lease is taken every 3 s, the session checked every 1 s (real),
  // while the clock moves 10 s every 100 ms: 1000 s over the run.
  const host = h.run(HOST, { ...h.vars, HMU_HOST_RENEW_MS: "3000" });
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    h.clock.advance(10_000);
  }
  expect(await host).toBe(EXIT_OK);
  expect(h.out.take()).toContain(`answered ${id}`);
  const t = await thread(h, id);
  expect(t.length).toBe(2);
  expect(t[1]?.[1]).toBe("done");
});
