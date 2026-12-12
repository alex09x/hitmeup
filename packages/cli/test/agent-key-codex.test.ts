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
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CODEX_CONFIG, runQuiet } from "../src/agent-key-codex.ts";
import { buildWithKey } from "./agent-key-build.ts";
import { holding, listing, logged, reported, SERVICE, stand } from "./agent-key-support.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

function fresh(over: Parameters<typeof stand>[0] = {}) {
  const t = stand({ name: "api-two", ...over });
  const home = process.env.HOME;
  process.env.HOME = t.home;
  cleanup.push(() => {
    process.env.HOME = home;
    rmSync(t.base, { recursive: true, force: true });
  });
  return t;
}

/** The calls of a fake codex, the machine's probe named as such. */
const shape = (calls: string[]) =>
  calls.map((c) => (c.startsWith("exec --skip-git-repo-check") ? "probe" : c));

const owner = (home: string) =>
  listing(join(home, ".codex")).concat(listing(join(home, ".claude")));

test("the fake codex behaves like the real one: without the ephemeral store it writes auth.json with the key", async () => {
  const t = fresh();
  const home = join(t.base, "plain-codex-home");
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: t.home,
    CODEX_HOME: home,
    CODEX_API_KEY: t.key,
  };
  const run = (args: string[]) =>
    Bun.spawnSync({ cmd: [t.programs.codex, ...args], env, cwd: t.dump, stdin: "ignore" }).exitCode;
  expect(run(["exec"])).toBe(0);
  expect(readFileSync(join(home, "auth.json"), "utf8")).toContain(t.key);
  writeFileSync(join(home, "config.toml"), CODEX_CONFIG);
  rmSync(join(home, "auth.json"));
  expect(run(["exec"])).toBe(0);
  expect(existsSync(join(home, "auth.json"))).toBe(false);
  // The preflight's question loads the configuration and is answered without a key.
  const q = await runQuiet(
    t.programs.codex,
    ["login", "status"],
    { ...env, CODEX_API_KEY: "" },
    10_000,
  );
  expect([q.code, q.out.trim()]).toEqual([1, "Not logged in"]);
});

test("c2, c5: Codex runs with its own CODEX_HOME and the key only in its environment; no file holds the key", async () => {
  const t = fresh();
  const before = owner(t.home);
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const job = t.job(k);
  const argv = [t.programs.codex, "exec"];
  const done = await job.agent(argv, t.s.cwd, "the prompt", 10_000, [["HOME", t.home]]);
  expect(done.exit).toBe(0);
  const env = reported(t.dump, "codex-env.txt");
  expect(env.CODEX_HOME).toBe(t.own);
  expect(t.own.startsWith(`${t.state}/`)).toBe(true);
  expect(env.OPENAI_API_KEY).toBe(t.key);
  expect(env.CODEX_API_KEY).toBe(t.key);
  expect(env.ANTHROPIC_API_KEY).not.toBe(t.key);
  // From inside the running Codex: no file under the worker state held the key, and its own
  // home held nothing but the machine's config.toml.
  expect(readFileSync(join(t.dump, "codex-snapshot.txt"), "utf8")).toBe("");
  expect(readFileSync(join(t.dump, "codex-home.txt"), "utf8")).toBe("config.toml\n");
  // And after it too: the key is in no file under the worker state, nor in the agent's output.
  expect(holding(t.state, t.key)).toEqual([]);
  expect(listing(t.own).map((l) => l.split(" ")[0])).toEqual(["config.toml"]);
  expect(readFileSync(join(t.own, "config.toml"), "utf8")).toBe(CODEX_CONFIG);
  expect(done.tail(500)).toBe("codex ran with ***");
  expect(shape(logged(t.bin, "codex.log"))).toEqual(["login status", "probe", "exec"]);
  // The probe's throwaway home is gone.
  expect(readdirSync(dirname(t.own))).toEqual([t.agent]);
  expect(owner(t.home)).toEqual(before);
  expect(t.offs).toEqual([]);
});

test("c3: another credential store and a leftover auth.json are replaced and deleted; codex login never runs", async () => {
  const t = fresh();
  mkdirSync(t.own, { recursive: true, mode: 0o700 });
  writeFileSync(join(t.own, "config.toml"), 'cli_auth_credentials_store = "file"\n');
  writeFileSync(join(t.own, "auth.json"), '{"OPENAI_API_KEY":"sk-left-by-an-earlier-run"}\n');
  writeFileSync(join(t.own, ".credentials.json"), "{}\n");
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  for (const scope of ["s1", "s2"]) {
    const cwd = join(t.s.job.folder, scope, "tree");
    mkdirSync(cwd, { recursive: true });
    const done = await t.job(k).agent([t.programs.codex, "exec"], cwd, "x", 10_000, []);
    expect(done.exit).toBe(0);
    expect(readFileSync(join(t.own, "config.toml"), "utf8")).toBe(CODEX_CONFIG);
    expect(existsSync(join(t.own, "auth.json"))).toBe(false);
    expect(existsSync(join(t.own, ".credentials.json"))).toBe(false);
    // An edit between Runs does not stand: the file is written anew before the next.
    writeFileSync(join(t.own, "config.toml"), 'cli_auth_credentials_store = "file"\n');
  }
  const calls = shape(logged(t.bin, "codex.log"));
  expect(calls.filter((c) => c.startsWith("login") && c !== "login status")).toEqual([]);
  expect(holding(t.state, t.key)).toEqual([]);
});

test("c4: a Codex that rejects the configuration refuses the Run before the Keychain is read", async () => {
  const t = fresh({ oldCodex: true });
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const done = await t.job(k).agent([t.programs.codex, "exec"], t.s.cwd, "x", 10_000, []);
  expect(done.ok()).toBe(false);
  const why = done.why("agent");
  expect(why).toContain("Run refused");
  expect(why).toContain("does not accept the credential store set to ephemeral");
  expect(why).toContain("agent api-two");
  expect(why).toContain(SERVICE);
  expect(why).not.toContain(t.key);
  expect(logged(t.bin, "security.log")).toEqual([]);
  expect(logged(t.bin, "codex.log")).toEqual(["login status"]);
  expect(listing(t.own).map((l) => l.split(" ")[0])).toEqual(["config.toml"]);
});

test("c4: a program not known to take the key from the environment is refused and nothing is prepared", async () => {
  const t = fresh();
  const other = join(t.bin, "codex-cli-wrapper");
  copyFileSync(t.programs.codex, other);
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const done = await t.job(k).agent([other, "exec"], t.s.cwd, "x", 10_000, []);
  const why = done.why("agent");
  expect(why).toContain("not known to take the API key from the environment");
  expect(why).toContain("agent api-two");
  expect(why).toContain(SERVICE);
  expect(logged(t.bin, "security.log")).toEqual([]);
  expect(logged(t.bin, "codex.log")).toEqual([]);
  expect(listing(t.own)).toEqual([]);
});

test("c4: a Codex named codex that loads the configuration but takes no key from the environment is refused before the Keychain is read", async () => {
  const t = fresh({ ignoresKey: true });
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const done = await t.job(k).agent([t.programs.codex, "exec"], t.s.cwd, "x", 10_000, []);
  expect(done.ok()).toBe(false);
  const why = done.why("agent");
  expect(why).toContain("Run refused");
  expect(why).toContain("does not take the API key from the environment");
  expect(why).toContain("agent api-two");
  expect(why).toContain(SERVICE);
  expect(why).not.toContain(t.key);
  expect(logged(t.bin, "security.log")).toEqual([]);
  expect(shape(logged(t.bin, "codex.log"))).toEqual(["login status", "probe"]);
  // Nothing in the agent's own home but the machine's config.toml; the probe's home is gone.
  expect(listing(t.own).map((l) => l.split(" ")[0])).toEqual(["config.toml"]);
  expect(readdirSync(dirname(t.own))).toEqual([t.agent]);
  expect(existsSync(join(t.dump, "codex-env.txt"))).toBe(false);
});

test("c4: the adapter itself is the launcher that is proved, through a session and a prompt; a wrapper that sets variables is refused", async () => {
  const t = fresh();
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const ok = await k.launch([t.programs.acp]);
  expect("set" in ok).toBe(true);
  // The adapter was started with the probe's own home and answered it; its Codex used the probe key.
  expect(logged(t.bin, "acp.log")).toEqual([""]);
  expect(shape(logged(t.bin, "codex.log"))).toEqual(["exec"]);
  expect(logged(t.bin, "security.log")).toEqual([`find-generic-password -s ${SERVICE} -w`]);
  expect(readdirSync(dirname(t.own))).toEqual([t.agent]);
  // `env` could replace the CODEX_HOME that was checked: it is not a launcher the machine follows.
  const wrapped = await k.launch(["env", `CODEX_HOME=${t.base}`, t.programs.codex, "exec"]);
  expect("refused" in wrapped && wrapped.refused).toContain("not known to take the API key");
  // An adapter whose Codex ignores the key is refused before the Keychain is read.
  const other = fresh({ ignoresKey: true });
  const ka = other.keyAgent();
  cleanup.push(() => ka.forget());
  const bad = await ka.launch([other.programs.acp]);
  expect("refused" in bad && bad.refused).toContain(
    "does not take the API key from the environment",
  );
  expect(logged(other.bin, "security.log")).toEqual([]);
});

test("c4: a launcher that does nothing with the key is no proof: a script that exits, and one that stalls, are refused", async () => {
  const t = fresh();
  const quits = join(t.bin, "codex-acp-quits");
  writeFileSync(quits, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const k = t.keyAgent({ probeMs: 1500 });
  cleanup.push(() => k.forget());
  const none = await k.launch([quits]);
  // Not known by its name as an adapter: refused for that; named as one it is probed and shows nothing.
  expect("refused" in none).toBe(true);
  const named = join(t.bin, "x", "codex-acp");
  mkdirSync(dirname(named));
  copyFileSync(quits, named);
  const quit = await k.launch([named]);
  expect("refused" in quit && quit.refused).toContain(
    "stopped with status 0 before it used the key",
  );
  const idle = join(t.bin, "y", "codex-acp");
  mkdirSync(dirname(idle));
  writeFileSync(idle, "#!/bin/sh\nsleep 30\n", { mode: 0o700 });
  const idled = await k.launch([idle]);
  expect("refused" in idled && idled.refused).toContain("did not show that it takes the API key");
  // The Codex that stalls before it sends anything is no proof either.
  const s = fresh({ stalls: true });
  const ks = s.keyAgent({ probeMs: 1500 });
  cleanup.push(() => ks.forget());
  const stalled = await ks.launch([s.programs.codex, "exec"]);
  expect("refused" in stalled && stalled.refused).toContain(
    "did not show that it takes the API key",
  );
  for (const x of [t, s]) expect(logged(x.bin, "security.log")).toEqual([]);
  expect(readdirSync(dirname(s.own))).toEqual([s.agent]);
});

test("c2, c3: a command that sets the credential store is refused before anything is prepared or read; the prompt is not looked at", async () => {
  const t = fresh();
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const store = "cli_auth_credentials_store";
  for (const argv of [
    [t.programs.codex, "exec", "-c", `${store}="file"`],
    [t.programs.codex, "--config", `${store}=keyring`, "exec"],
    [t.programs.codex, `--config=${store}="auto"`, "exec"],
    [t.programs.codex, "exec", `-c${store}=file`],
    [t.programs.acp, "-c", `profiles.x.${store}="file"`],
  ]) {
    const r = await k.launch(argv);
    expect("refused" in r && r.refused).toContain("sets the Codex credential store");
    expect("refused" in r && r.refused).toContain("agent api-two");
    expect("refused" in r && r.refused).toContain(SERVICE);
  }
  expect(logged(t.bin, "security.log")).toEqual([]);
  expect(logged(t.bin, "codex.log")).toEqual([]);
  expect(existsSync(t.own)).toBe(false);
  // The machine's own value, and a prompt that names the setting, are no override.
  const same = await k.launch([t.programs.codex, "exec", "-c", `${store}="ephemeral"`]);
  expect("set" in same).toBe(true);
  const prompt = await k.launch([t.programs.codex, "exec", `explain ${store}="file" in the docs`]);
  expect("set" in prompt).toBe(true);
});

test("c7: a build Run's checks and Git get neither the keys nor the agent's CODEX_HOME", async () => {
  const t = fresh();
  const before = owner(t.home);
  const k = t.keyAgent();
  cleanup.push(() => k.forget());
  const seen = await buildWithKey(t, k, [t.programs.codex, "exec"], "codex-env.txt");
  expect(seen.agent.CODEX_HOME).toBe(t.own);
  expect(seen.agent.CODEX_API_KEY).toBe(t.key);
  for (const env of [seen.check, seen.git]) {
    for (const v of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"])
      expect(env[v] ?? "").not.toBe(t.key);
    expect(env.CODEX_HOME).not.toBe(t.own);
    expect(JSON.stringify(env)).not.toContain(t.own);
  }
  expect(owner(t.home)).toEqual(before);
});
