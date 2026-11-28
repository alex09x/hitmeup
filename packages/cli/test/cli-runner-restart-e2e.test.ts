/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a Runner that was cut short finds when it starts again
// (crates/hmu/tests/cli_runner_restart.rs): a result kept before a crash is
// pushed once and ended once; an end the server took is answered the same
// again; a ref at another commit is never overwritten; a Run whose Runner
// died gives its Ticket back.

import { expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { tryLock } from "../src/lock.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git, pass, results, shop, state, ticket } from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

const pageChecks = () => [["test", "-f", "index.html"]];

/** An agent that adds a line to the page each time it runs. */
const writer = (h: Harness) => agent(h.dir, "agent-page", "echo '<h1>web</h1>' >> index.html");

/** The one Run kept on this machine: its file and what it holds. */
function kept(h: Harness): [string, Json] {
  const dir = join(state(h), "runs");
  const files = readdirSync(dir).map((f) => join(dir, f));
  expect(files.length).toBe(1);
  const file = files[0] ?? "";
  return [file, JSON.parse(readFileSync(file, "utf8")) as Json];
}

const at = (v: unknown, ...path: string[]) =>
  path.reduce<unknown>((x, k) => (x as Json | undefined)?.[k], v);

/** A pass that ends as a crash after `step`. */
async function crashAfter(h: Harness, step: string): Promise<void> {
  const [code] = await pass(h, { HMU_RUNNER_ENDS_AFTER: step });
  expect(code).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain(`ended after ${step}`);
}

const dropProfiles = (h: Harness) => {
  const file = join(h.configDir(), "runner/shop/builder.json");
  const cfg = JSON.parse(readFileSync(file, "utf8")) as Json;
  cfg.profiles = {};
  writeFileSync(file, JSON.stringify(cfg));
};

function hook(origin: string, body: string): string {
  const path = join(origin, "hooks/pre-receive");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("a pending claim refuses a changed provider policy", async () => {
  const h = await Harness.start();
  await shop(h, writer(h), pageChecks());
  const dir = state(h);
  mkdirSync(dir, { recursive: true });
  const saved = { key: "lost-answer", allowed: [], provider: { tool: "old", model: "v1" } };
  writeFileSync(join(dir, "claim.json"), JSON.stringify(saved));
  expect((await pass(h))[0]).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("pending claim has different provider labels");
  expect(JSON.parse(readFileSync(join(dir, "claim.json"), "utf8"))).toEqual(saved);
  expect((await ticket(h)).state).toBe("ready");
});

test("an unconfirmed push keeps the result, and recovery uses its original inputs", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h), pageChecks());
  await crashAfter(h, "kept");
  const [, before] = kept(h);
  const away = join(h.dir, "away.git");
  renameSync(origin, away);
  expect((await pass(h))[0]).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("The push is unconfirmed");
  expect(kept(h)[1]).toEqual(before);
  expect((await ticket(h)).state).toBe("running");
  renameSync(away, origin);
  dropProfiles(h);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  expect((await ticket(h)).state).toBe("review");
  expect(results(origin)[0]?.[1]).toBe(String(at(before, "end", "result", "head_sha")));
});

test("three explicit push refusals end the run", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h), pageChecks());
  await crashAfter(h, "kept");
  hook(origin, "echo 'Refused by the test remote' >&2\nexit 1");
  dropProfiles(h);
  for (const n of [1, 2]) {
    expect((await pass(h))[0]).not.toBe(EXIT_OK);
    expect(h.err.take()).toContain("The remote refused the push");
    expect(kept(h)[1].push_refusals).toBe(n);
    expect((await ticket(h)).state).toBe("running");
  }
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const t = await ticket(h);
  expect(t.state).toBe("ready");
  expect(String(((t.runs as Json[])[0] as Json).why)).toContain("Refused by the test remote");
  expect(results(origin)).toEqual([]);
});

test("a confirmed refusal survives a lost ref lookup", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h), pageChecks());
  await crashAfter(h, "kept");
  const path = hook(origin, 'mv "$PWD" "$PWD-away"\nexit 1');
  expect((await pass(h))[0]).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("The push is unconfirmed");
  expect(kept(h)[1].push_refusals).toBe(1);
  expect((await ticket(h)).state).toBe("running");
  renameSync(`${origin}-away`, origin);
  rmSync(path);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  expect(results(origin).length).toBe(1);
});

test("a result kept before a crash is pushed once and ended once", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h), pageChecks());
  // The result is on its ref; the Runner dies before it says so.
  await crashAfter(h, "pushed");
  const refs = results(origin);
  expect(refs.length).toBe(1);
  expect((await ticket(h)).state).toBe("running");
  expect(at(kept(h)[1], "end", "result", "head_sha")).toBe(refs[0]?.[1]);
  // It starts again: the ref is at the saved commit, so it is left, and the
  // same end is sent.
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("ended; the Ticket is in review");
  // No second Run.
  expect(out).not.toContain("started");
  expect(results(origin)).toEqual(refs);
  const t = await ticket(h);
  expect((t.runs as Json[]).length).toBe(1);
  expect(((t.runs as Json[])[0] as Json).state).toBe("done");
  expect(readdirSync(join(state(h), "runs"))).toEqual([]);
});

test("a lost answer is given again, and a ref at another commit is never overwritten", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h), pageChecks());
  // The server took the end; the Runner dies before it knows.
  await crashAfter(h, "ended");
  expect((await ticket(h)).state).toBe("review");
  let [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  // The same answer again.
  expect(out).toContain("ended; the Ticket is in review");
  const first = results(origin);
  expect(first.length).toBe(1);
  // A person returns it: a round of fixes, from the result before.
  await ok(h, ["-p", "shop", "ticket", "move", "site#1", "ready"]);
  await crashAfter(h, "kept");
  const [, k] = kept(h);
  expect(at(k, "handoff", "previous", "head_sha")).toBe(first[0]?.[1]);
  const ownRef = String(at(k, "handoff", "run", "ref"));
  const head = String(at(k, "end", "result", "head_sha"));
  // The fix is on top of the result before it: two lines now.
  const page = git(h.dir, [
    "--git-dir",
    join(state(h), "repos/web.git"),
    "show",
    `${head}:index.html`,
  ]);
  expect(page).toBe("<h1>web</h1>\n<h1>web</h1>");
  // Something else put another commit on the Run's ref meanwhile.
  const other = git(h.dir, ["--git-dir", origin, "rev-parse", "refs/heads/main"]);
  git(h.dir, ["--git-dir", origin, "update-ref", ownRef, other]);
  [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("the ref of this Run is at another commit on the remote");
  expect(out).toContain("it was not overwritten");
  expect(out).toContain("the Ticket is in ready");
  // Left as it was.
  expect(git(h.dir, ["--git-dir", origin, "rev-parse", ownRef])).toBe(other);
  // The same pass went on to a fresh attempt, on its own new ref.
  expect(out).toContain("ended; the Ticket is in review");
  expect(results(origin).length).toBe(3);
  // A Runner that died during a Run: the Run ends as failed, and the Ticket
  // is Ready for a fresh attempt.
  await ok(h, ["-p", "shop", "ticket", "move", "site#1", "ready"]);
  await crashAfter(h, "kept");
  const [file, k2] = kept(h);
  k2.end = null;
  writeFileSync(file, JSON.stringify(k2));
  [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("failed (the Runner stopped during the Run); the Ticket is in ready");
  // One Runner works on a state: a second one does not start.
  const lockFile = join(state(h), "lock");
  expect(existsSync(lockFile)).toBe(true);
  const held = tryLock(lockFile);
  expect(held).toBeDefined();
  try {
    expect((await pass(h))[0]).not.toBe(EXIT_OK);
    expect(h.err.take()).toContain("another Runner works with");
  } finally {
    held?.close();
  }
});
