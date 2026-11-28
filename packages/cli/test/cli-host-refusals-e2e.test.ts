/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu host` waits out a server it cannot reach; `--once` still fails at
// once (crates/hmu/tests/cli_host_down.rs). And what the host does when the
// server refuses its reply for good (cli_host_refusals.rs): past the hop
// limit the message is acked unanswered and the host goes on; taken by
// another session it is never acked.

import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { creds, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { jsonOf, keyOf, moveServer, ok } from "./hosting.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

async function shopWith(agents: string[]): Promise<Harness> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  await ok(h, ["project", "new", "shop"]);
  for (const a of agents) {
    await ok(h, ["-p", "shop", "agent", "new", a]);
    await ok(h, ["agent", "enroll", `shop/${a}`]);
  }
  return h;
}

test("a host waits for a server it cannot reach", async () => {
  const h = await shopWith(["builder"]);
  // Nothing listens there (the discard port of the loopback).
  moveServer(h, "http://127.0.0.1:9");
  // One pass: told at once, never a wait.
  expect(await h.run(["--as", "shop/builder", "host", "--once"])).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("cannot reach the server");
  h.out.take();
  // Hosting: it waits, says so once, and is still running when it is stopped.
  let ended = false;
  const hosting = h.run(["--as", "shop/builder", "host"]).finally(() => {
    ended = true;
  });
  await Bun.sleep(3000);
  expect(ended).toBe(false);
  process.emit("SIGTERM");
  await hosting;
  expect(h.out.take().split("the server is not reachable").length - 1).toBe(1);
});

/** The id and hops of the message a `--json` send or reply printed. */
function sent(out: string): [string, number] {
  const m = jsonOf(out).message as Json;
  return [String(m.id), Number(m.hops)];
}

function answering(h: Harness, script: string, more: Json = {}): void {
  const bin = join(h.dir, "agent-stub");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  const pdir = join(h.configDir(), "host", "shop");
  mkdirSync(pdir, { recursive: true });
  writeFileSync(
    join(pdir, "builder.json"),
    JSON.stringify({ agent_id: keyOf(h).agent_id, command: [bin], cwd: h.dir, ...more }),
  );
}

test("a reply past the hop limit is acked unanswered and the host goes on", async () => {
  const h = await shopWith(["builder", "helper"]);
  await ok(h, ["-p", "shop", "group", "new", "ops"]);
  for (const a of ["builder", "helper"]) await ok(h, ["-p", "shop", "group", "add", "ops", a]);
  // The chain's first message; builder's turns must fall on odd hops so
  // helper's last reply to builder has the limit's hops.
  const root = async (a: string) =>
    sent(await ok(h, ["--as", `shop/${a}`, "--json", "send", "#ops", "go"]));
  let [last, hops] = await root("builder");
  let turn = "helper";
  if (hops % 2 !== 1) {
    [last, hops] = await root("helper");
    turn = "builder";
  }
  // Each answers the other until helper's reply carries the limit (8).
  const toBuilder: string[] = [];
  while (!(turn === "builder" && hops === 8)) {
    // By name: an agent's reply wakes another agent only so.
    const other = turn === "helper" ? "builder" : "helper";
    [last, hops] = sent(
      await ok(h, ["--as", `shop/${turn}`, "--json", "reply", last, `@${other} ok`]),
    );
    if (turn === "helper") toBuilder.push(last);
    turn = other;
  }
  // builder's command line took its deliveries as it answered: the ones it
  // answered are done; the last one is freed when that lease lapses.
  toBuilder.pop();
  if (toBuilder.length > 0) await ok(h, ["--as", "shop/builder", "ack", ...toBuilder]);
  h.clock.advance(11 * 60_000);
  answering(h, "echo ok");
  // Its reply would be hop 9: refused, acked unanswered, the host goes on.
  const code = await h.run(["--as", "shop/builder", "host", "--once"]);
  const out = h.out.take();
  expect(code).toBe(EXIT_OK);
  expect(out).toContain(`not answered ${last} from @helper`);
  expect(out).toContain("loop_guard.max_hops");
  // Its profile says so: not "answered".
  const tok = creds.load(h.configDir())?.token ?? "";
  const v = (await (
    await fetch(`${h.srv.url}/v1/projects/shop/agents/builder`, {
      headers: { "Hmu-Version": "1", Authorization: `Bearer ${tok}` },
    })
  ).json()) as Json;
  const run = ((v.runtime as Json).last as Json).last_run as Json;
  expect(run.ok).toBe(false);
  expect(String(run.note)).toContain("loop_guard.max_hops");
  // Acked: nothing more for it, and no reply was posted.
  expect(await h.run(["--as", "shop/builder", "host", "--once"])).toBe(EXIT_OK);
  expect(h.out.take()).not.toContain(last);
  const thread = jsonOf(await ok(h, ["-p", "shop", "--json", "thread", last]));
  expect((thread.items as Json[]).filter((m) => m.reply_to === last)).toEqual([]);
});

test("a reply refused because another session took the message is never acked", async () => {
  // delivery.taken (409, refetch) is not a final refusal: the message may
  // still be the other session's work.
  const h = await shopWith(["builder"]);
  const [started, go] = [join(h.dir, "started"), join(h.dir, "go")];
  answering(h, `touch '${started}'\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\necho ok`, {
    timeout_s: 120,
  });
  const [id] = sent(await ok(h, ["-p", "shop", "--json", "send", "dm:@builder", "do it"]));
  // The host never renews during the run; its lease lapses and the command
  // line's session takes the message meanwhile.
  const host = h.run(["--as", "shop/builder", "host", "--once"], {
    ...h.vars,
    HMU_HOST_RENEW_MS: "600000",
  });
  const until = Date.now() + 30_000;
  while (!existsSync(started) && Date.now() < until) await Bun.sleep(50);
  const came = existsSync(started);
  if (came) {
    h.clock.advance(11 * 60_000);
    await ok(h, ["-p", "shop", "--as", "shop/builder", "take", id]);
  }
  writeFileSync(go, "");
  const code = await host;
  expect(came).toBe(true);
  const err = h.err.take();
  // The host stops as before.
  expect(code).not.toBe(EXIT_OK);
  expect(err).toContain("delivery.taken");
  expect(h.out.take()).not.toContain("not answered");
  // Still the other session's, not acked; nothing posted.
  const inbox = await ok(h, ["--as", "shop/builder", "inbox"]);
  expect(inbox).toContain(id);
  expect(inbox).toContain("[taken");
  const thread = jsonOf(await ok(h, ["-p", "shop", "--json", "thread", id]));
  expect((thread.items as Json[]).length).toBe(1);
});
