/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type Agent,
  type ApiKey,
  forgetSecret,
  hasRegisteredSecrets,
  maskRegistered,
  registerSecret,
} from "@hitmeup/proto";
import { closed, state, switchOff } from "../src/agent-budget.ts";
import { scanFor } from "../src/agent-key.ts";
import { withKey } from "../src/agent-key-route.ts";
import { chosenOptions } from "../src/route.ts";
import { Job } from "../src/runner-job.ts";
import { closeDir, openDir, readReport } from "../src/runner-report.ts";
import { type Kept, keep } from "../src/runner-state.ts";
import { buildWithKey } from "./agent-key-build.ts";
import {
  EMPTY,
  holding,
  listing,
  logged,
  MISSING,
  reported,
  SERVICE,
  stand,
} from "./agent-key-support.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

function fresh(over: Parameters<typeof stand>[0] = {}) {
  const t = stand(over);
  const home = process.env.HOME;
  // The owner's HOME is the temporary one: what the machine runs around the agent sees it too.
  process.env.HOME = t.home;
  cleanup.push(() => {
    process.env.HOME = home;
    rmSync(t.base, { recursive: true, force: true });
  });
  return t;
}

test("c1, c5, c8: the agent alone sees the Keychain key and its own folder; argv, handover and journal do not", async () => {
  const t = fresh();
  const owner = listing(join(t.home, ".claude")).concat(listing(join(t.home, ".codex")));
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const job = t.job(k);
  const argv = [t.programs.claude, "-p"];
  const done = await job.agent(argv, t.s.cwd, "the prompt", 10_000, [["HOME", t.home]]);
  expect(done.exit).toBe(0);
  const env = reported(t.dump, "claude-env.txt");
  expect(env.ANTHROPIC_API_KEY).toBe(t.key);
  expect(env.CLAUDE_CONFIG_DIR).toBe(t.own);
  expect(statSync(t.own).mode & 0o777).toBe(0o700);
  expect(statSync(dirname(t.own)).mode & 0o777).toBe(0o700);
  expect(env.OPENAI_API_KEY).not.toBe(t.key);
  expect(env.CODEX_API_KEY).not.toBe(t.key);
  expect(logged(t.bin, "security.log")).toEqual([`find-generic-password -s ${SERVICE} -w`]);
  // Not in argv: neither the agent's nor the one the machine started for the key.
  expect(readFileSync(join(t.dump, "claude-argv.txt"), "utf8")).not.toContain(t.key);
  // c8: what the agent printed as the key is masked in its output and its report.
  expect(done.tail(500)).toBe("the key is ***");
  const dir = openDir(dirname(t.s.cwd));
  try {
    // On disk the key is masked where it lies, as many `*` as the key had bytes.
    expect(readReport(dir)).toBe(`report ${"*".repeat(t.key.length)}\n`);
  } finally {
    closeDir(dir);
  }
  // A key agent stays in the worker's pipes: no handover record is written.
  expect(job.canHandOver(argv)).toBe(false);
  expect(existsSync(t.s.record)).toBe(false);
  const kept: Kept = {
    handoff: t.s.handoff,
    end_key: "k",
    end: { failed: done.why("agent"), report: `report ${t.key}` },
    push_refusals: 0,
    last_push_refusal: null,
  };
  keep(t.state, kept);
  expect(readFileSync(join(t.state, "runs", "R1.json"), "utf8")).not.toContain(t.key);
  // The agent wrote the key into its report: the file on disk is masked too, so a preserved
  // Run or a carry-over never holds it. No file under the worker state or the Run does.
  expect(readFileSync(join(dirname(t.s.cwd), "report.md"), "utf8")).toBe(
    `report ${"*".repeat(t.key.length)}\n`,
  );
  expect(holding(t.state, t.key)).toEqual([]);
  expect(holding(dirname(t.s.cwd), t.key)).toEqual([]);
  expect(holding(t.own, t.key)).toEqual([]);
  // c5: the owner's ~/.claude and ~/.codex are as they were.
  expect(listing(join(t.home, ".claude")).concat(listing(join(t.home, ".codex")))).toEqual(owner);
  expect(t.offs).toEqual([]);
});

test("c8: a missing Keychain item or an empty key refuses the Run, naming the service and never the key", async () => {
  for (const service of [MISSING, EMPTY]) {
    const t = fresh({ service });
    const k = t.keyAgent();
    cleanup.push(() => k.forget());
    const done = await t.job(k).agent([t.programs.claude, "-p"], t.s.cwd, "x", 10_000, []);
    expect(done.ok()).toBe(false);
    const why = done.why("agent");
    expect(why).toContain("Run refused");
    expect(why).toContain(service);
    expect(why).toContain("agent api-one");
    expect(why).not.toContain(t.key);
    expect(why).toContain(service === EMPTY ? "empty key" : "no readable item");
    // The agent never started.
    expect(existsSync(join(t.dump, "claude-env.txt"))).toBe(false);
    expect(hasRegisteredSecrets() && maskRegistered(t.key) !== t.key).toBe(false);
  }
});

test("c6: a file with the key in the agent's folder is deleted and the agent switched off", async () => {
  const t = fresh();
  // The ledger that routing reads (agent-budget): a switch-off there closes the agent.
  const setting: ApiKey = { keychain: SERVICE, budget_usd: 200 };
  const entry = { name: t.agent, family: "anthropic", api_key: setting } as Agent;
  const k = t.keyAgent({
    switchOff: (a, why) => switchOff(t.config, a, why, Date.now()),
    off: () => state(t.config, t.agent, setting, Date.now()).off?.reason,
  });
  cleanup.push(() => k.forget());
  expect(closed(t.config, entry, Date.now())).toBeUndefined();
  const done = await t
    .job(k)
    .agent([t.programs.claude], t.s.cwd, "x", 10_000, [["FAKE_LEAK", "1"]]);
  expect(done.exit).toBe(0);
  expect(existsSync(join(t.own, "leak.json"))).toBe(false);
  expect(existsSync(join(t.own, "state.json"))).toBe(true);
  const why = state(t.config, t.agent, setting, Date.now()).off?.reason;
  expect(why).toContain("the CLI wrote the API key to a file in its own folder (leak.json)");
  expect(why).not.toContain(t.key);
  // Routing's own check sees the agent closed, with that reason.
  const gate = closed(t.config, entry, Date.now());
  expect(gate).toContain("switched off");
  expect(gate).toContain("leak.json");
  expect(gate).not.toContain(t.key);
  expect(readFileSync(join(t.config, "worker", "budget.json"), "utf8")).not.toContain(t.key);
  // Switched off: the next start is refused before the Keychain is read.
  const before = logged(t.bin, "security.log").length;
  const again = await t.job(k).agent([t.programs.claude], t.s.cwd, "x", 10_000, []);
  expect(again.why("agent")).toContain("the agent is switched off");
  expect(logged(t.bin, "security.log").length).toBe(before);
});

test("c9: an agent without the api_key setting is launched exactly as before", async () => {
  const t = fresh();
  const chosen = { argv: [t.programs.claude], acp: false, agent: "plain", release: () => {} };
  const plain = { name: "plain", family: "anthropic" } as Agent;
  expect(withKey(t.config, plain, chosen)).toBe(chosen);
  expect("key" in chosenOptions(chosen)).toBe(false);
  // A key that another Run of this process has registered does not change how this one starts.
  registerSecret("sk-of-a-concurrent-api-run");
  cleanup.push(() => forgetSecret("sk-of-a-concurrent-api-run"));
  const job = t.job(undefined);
  const done = await job.agent([t.programs.claude], t.s.cwd, "x", 10_000, []);
  expect(done.exit).toBe(0);
  const env = reported(t.dump, "claude-env.txt");
  expect(env.ANTHROPIC_API_KEY).toBe(process.env.ANTHROPIC_API_KEY ?? "<unset>");
  expect(env.CLAUDE_CONFIG_DIR).toBe(process.env.CLAUDE_CONFIG_DIR ?? "<unset>");
  // Detached with its handover record, as an agent always was.
  expect(job.canHandOver([t.programs.claude])).toBe(true);
  expect(existsSync(t.s.record)).toBe(true);
  expect(existsSync(dirname(t.own))).toBe(false);
  expect(logged(t.bin, "security.log")).toEqual([]);
});

test("the backstop finds a key that straddles its pieces, in a file of any size", async () => {
  const t = fresh();
  const dir = join(t.own, "deep");
  mkdirSync(dir, { recursive: true });
  const piece = 1024 * 1024;
  writeFileSync(
    join(dir, "straddle.bin"),
    Buffer.concat([Buffer.alloc(piece - 5, "a"), Buffer.from(t.key), Buffer.alloc(9, "b")]),
  );
  writeFileSync(join(dir, "clean.bin"), Buffer.alloc(3 * piece, "x"));
  expect(await scanFor(t.own, t.key)).toEqual(["deep/straddle.bin"]);
  expect(existsSync(join(dir, "straddle.bin"))).toBe(false);
  expect(existsSync(join(dir, "clean.bin"))).toBe(true);
});

test("no weekly-limit reading follows an agent on an API key; a subscription agent still gets it", async () => {
  const t = fresh();
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  let after = 0;
  const hook = async () => {
    after++;
  };
  const keyed = new Job({ ...t.s.job.j, managed: true, after: hook, key: k });
  await keyed.agent([t.programs.claude], t.s.cwd, "x", 10_000, []);
  expect(after).toBe(0);
  const plain = new Job({ ...t.s.job.j, managed: true, after: hook });
  // Each Run has its own folder.
  const cwd = join(t.s.job.folder, "s2", "tree");
  mkdirSync(cwd, { recursive: true });
  await plain.agent([t.programs.claude], cwd, "x", 10_000, []);
  expect(after).toBe(1);
});

test("the chosen place's release lets the key go from the mask registry", async () => {
  const t = fresh();
  let released = 0;
  const a = {
    name: "api-one",
    family: "anthropic",
    api_key: { keychain: SERVICE, budget_usd: 200 },
  } as Agent;
  const chosen = withKey(t.config, a, {
    argv: [t.programs.claude],
    acp: false,
    agent: "api-one",
    release: () => released++,
  });
  const key = chosen.key;
  if (key === undefined) throw new Error("no key agent");
  expect(key.agent).toBe("api-one");
  expect(key.service).toBe(SERVICE);
  expect(chosenOptions(chosen).key).toBe(key);
  let forgot = 0;
  key.forget = () => forgot++;
  chosen.release?.();
  expect([released, forgot]).toEqual([1, 1]);
  // What forget does: the key read for a start leaves the registry.
  const k = t.keyAgent();
  const launched = await k.launch([t.programs.claude]);
  expect("set" in launched).toBe(true);
  expect(maskRegistered(t.key)).toBe("***");
  k.forget();
  expect(maskRegistered(t.key)).toBe(t.key);
});

test("c7: a build Run's checks and Git get none of the key's entries", async () => {
  const t = fresh();
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const seen = await buildWithKey(t, k, [t.programs.claude], "claude-env.txt");
  expect(seen.agent.ANTHROPIC_API_KEY).toBe(t.key);
  for (const env of [seen.check, seen.git]) {
    for (const v of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"])
      expect(env[v] ?? "").not.toBe(t.key);
    expect(env.CLAUDE_CONFIG_DIR).not.toBe(t.own);
    expect(JSON.stringify(env)).not.toContain(t.key);
  }
});
