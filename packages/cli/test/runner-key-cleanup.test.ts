/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { maskRegistered } from "@hitmeup/proto";
import { state as budget } from "../src/agent-budget.ts";
import { KEY_CLEANUP, keyCleanupEntries, saveKeyCleanup } from "../src/agent-key-cleanup.ts";
import { CleanupDir } from "../src/agent-key-path.ts";
import { keyProcess, waitForKeyGroup } from "../src/agent-key-process.ts";
import { inspect, processStart } from "../src/runner-handover.ts";
import { LAUNCH_KEY_UNAVAILABLE } from "../src/runner-key-recover.ts";
import { indexPath } from "../src/runner-place.ts";
import * as kept from "../src/runner-state.ts";
import { loadCatalog, saveCatalog } from "../src/worker-catalog.ts";
import { holding } from "./agent-key-support.ts";
import { head, sh, url } from "./runner-end-kinds-support.ts";
import {
  cleanup,
  closeFixtures,
  crash,
  fixture,
  ID,
  KEY,
  SETTING,
} from "./runner-key-cleanup-support.ts";
import { endsOf, salvageOf, until } from "./runner-plan-recover-support.ts";

afterEach(closeFixtures);

test("a keyed agent starts behind a durable identity note, then normal completion clears it", async () => {
  const t = fixture();
  t.script(`printf '%s' "$$" > '${t.marker}'`);
  const w = t.runner();
  expect(await w.as(() => w.r.take(t.handoff, performance.now(), () => {}))).toBe("ran");
  const seen = readFileSync(t.observed, "utf8");
  expect(seen).not.toContain(KEY);
  const pid = Number(readFileSync(t.marker, "utf8"));
  expect(JSON.parse(seen)).toMatchObject({
    run: ID,
    agent: "fake-keyed",
    process: { pid, pgid: pid, start: expect.any(String) },
  });
  expect(existsSync(t.note)).toBe(false);
  expect(JSON.stringify(endsOf(t.m))).not.toContain(KEY);
  expect(endsOf(t.m)[0]?.[1].report).toBe(`report ${"*".repeat(KEY.length)}`);
  expect(maskRegistered(KEY)).toBe(KEY);
});

test("crash recovery stops the whole proved group before scrubbing and carrying over its files", async () => {
  const t = fixture();
  const term = join(t.m.dir, "term-seen");
  const member = join(t.m.dir, "member");
  const { group } = await crash(
    t,
    `
printf '%s' "$ANTHROPIC_API_KEY" > "$CLAUDE_CONFIG_DIR/credential"
trap 'touch "${term}"; exit 0' TERM
sh -c 'trap "" TERM; echo $$ > "$1"; while :; do printf "report %s\\n" "$ANTHROPIC_API_KEY" > ../report.md; sleep 0.03; done' x '${member}' &
while [ ! -s '${member}' ]; do sleep 0.02; done
touch '${t.marker}'
wait
`,
  );
  const pid = Number(readFileSync(member, "utf8"));
  const output = join(t.scope, "agent", "stdout.txt");
  writeFileSync(output, KEY);
  const verdict = join(t.scope, "verdict.json");
  const events = join(t.scope, "agent", "agent-output.jsonl");
  writeFileSync(verdict, JSON.stringify({ environment: { API_KEY: KEY }, reason: KEY }));
  writeFileSync(events, `${JSON.stringify({ API_KEY: KEY })}\n`);
  t.securityScript(`
test -f '${term}' || exit 7
for p in ${group.pid} ${pid}; do
  stat=$(/bin/ps -o stat= -p "$p")
  case "$stat" in ""|Z*) ;; *) exit 8 ;; esac
done
grep -qF -f '${t.value}' '${output}' || exit 9
`);
  const journal = join(t.m.state, "runs", `${ID}.json`);
  writeFileSync(
    journal,
    JSON.stringify({
      ...t.queued,
      end: { failed: "interrupted", report: KEY, review: { verdict: { landing_note: KEY } } },
    }),
  );
  let registered: string | undefined;
  t.m.endGone = () => {
    registered = maskRegistered(KEY);
    expect(JSON.parse(readFileSync(journal, "utf8")).end.review.verdict.landing_note).toBe("***");
    expect(readFileSync(journal, "utf8")).not.toContain(KEY);
    expect(existsSync(verdict)).toBe(false);
    expect(existsSync(events)).toBe(false);
    return "work.run_gone";
  };
  const w = t.runner();
  expect(await w.pass()).toBe("idle");
  expect(registered).toBe("***");
  expect(maskRegistered(KEY)).toBe(KEY);
  expect(existsSync(t.note)).toBe(false);
  expect(existsSync(join(t.home, "credential"))).toBe(false);
  expect(existsSync(t.root)).toBe(false);
  expect(existsSync(salvageOf(t.m))).toBe(true);
  expect(holding(salvageOf(t.m), KEY)).toEqual([]);
  expect(JSON.stringify([t.m.calls, t.m.said])).not.toContain(KEY);
}, 15_000);

test("crash recovery defers a live group after its recorded leader exits", async () => {
  const t = fixture();
  const orphan = join(t.m.dir, "orphan");
  const leave = join(t.m.dir, "leave");
  const { group } = await crash(
    t,
    `
sh -c 'trap "" TERM; echo $$ > "$1"; while :; do printf "report %s\n" "$ANTHROPIC_API_KEY" > ../report.md; sleep 0.03; done' x '${orphan}' &
while [ ! -s '${orphan}' ]; do sleep 0.02; done
touch '${t.marker}'
while [ ! -f '${leave}' ]; do sleep 0.02; done
`,
  );
  const pid = Number(readFileSync(orphan, "utf8"));
  const start = processStart(pid);
  if (start === undefined) throw new Error("the orphan writer did not start");
  cleanup.push(() => {
    if (processStart(pid) === start) process.kill(pid, "SIGKILL");
  });
  writeFileSync(leave, "");
  await until(() => inspect(group.pid).kind === "gone");
  expect(processStart(pid)).toBe(start);
  const fixedFiles = [t.note, join(t.cwd, "file.txt"), t.lookups];
  const before = fixedFiles.map((file) => readFileSync(file, "utf8"));
  const w = t.runner();
  expect(await w.pass()).toBe("idle");
  expect(processStart(pid)).toBe(start);
  expect(fixedFiles.map((file) => readFileSync(file, "utf8"))).toEqual(before);
  expect(endsOf(t.m)).toEqual([]);

  process.kill(pid, "SIGKILL");
  expect(await waitForKeyGroup(group.pgid)).toBe(true);
  expect(await w.pass()).toBe("idle");
  expect(existsSync(t.note)).toBe(false);
  expect(endsOf(t.m)).toHaveLength(1);
  expect(endsOf(t.m)[0]?.[1].failed).not.toBe(LAUNCH_KEY_UNAVAILABLE);
}, 15_000);

const wrongIdentities = ["start"];
for (const field of wrongIdentities) {
  test(`a live process with a different ${field} defers recovery without lookup or file changes`, async () => {
    const t = fixture();
    const { record, group } = await crash(t, `touch '${t.marker}'; sleep 60`);
    saveKeyCleanup(t.m.state, { ...record, process: { ...group, [field]: "different" } });
    const before = [t.note, t.report, t.lookups].map((file) => readFileSync(file, "utf8"));
    expect(await t.runner().pass()).toBe("idle");
    expect(processStart(group.pid)).toBe(group.start);
    expect([t.note, t.report, t.lookups].map((file) => readFileSync(file, "utf8"))).toEqual(before);
    expect(endsOf(t.m)).toEqual([]);
  });
}

test("a confirmed boot change clears the old process obligation without signaling a reused group", async () => {
  const t = fixture();
  const { record, group } = await crash(t, `touch '${t.marker}'; sleep 60`);
  process.kill(-group.pgid, "SIGKILL");
  expect(await waitForKeyGroup(group.pgid)).toBe(true);
  const unrelated = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
  cleanup.push(() => unrelated.kill("SIGKILL"));
  if (unrelated.pid === undefined) throw new Error("unrelated process did not start");
  const reused = keyProcess(unrelated.pid);
  saveKeyCleanup(t.m.state, {
    ...record,
    process: { ...reused, boot: "64c461e6-6945-47a1-8bea-11acc0a1c6d7" },
  });
  expect(await t.runner().pass()).toBe("idle");
  expect(processStart(reused.pid)).toBe(reused.start);
  expect(existsSync(t.note)).toBe(false);
  expect(endsOf(t.m)).toHaveLength(1);
});

test("an undeletable backstop finding switches off the agent and blocks the next Runner pass", async () => {
  const t = fixture();
  const lock = join(t.home, "locked");
  await crash(
    t,
    `
mkdir '${lock}'
printf '%s' "$ANTHROPIC_API_KEY" > '${lock}/leak'
touch '${t.marker}'; sleep 60
`,
  );
  const remove = CleanupDir.prototype.remove;
  const blocked = spyOn(CleanupDir.prototype, "remove").mockImplementation(function (
    this: CleanupDir,
    name,
  ) {
    if (name === "leak") throw new Error("test unlink failure");
    return remove.call(this, name);
  });
  cleanup.push(() => blocked.mockRestore());
  const w = t.runner();
  expect(await w.pass()).toBe("idle");
  expect(budget(t.m.configDir, "fake-keyed", SETTING, Date.now()).off?.reason).toContain(
    "the CLI wrote the API key to a file in its own folder",
  );
  expect(existsSync(join(lock, "leak"))).toBe(true);
  expect(existsSync(t.root)).toBe(true);
  expect(existsSync(t.note)).toBe(true);
  expect(endsOf(t.m)).toEqual([]);
  expect(await w.pass()).toBe("idle");
  expect(t.m.said.filter((line) => line.includes("API key cleanup is pending"))).toHaveLength(1);
  blocked.mockRestore();
  expect(await w.pass()).toBe("idle");
  expect(existsSync(join(lock, "leak"))).toBe(false);
  expect(existsSync(t.note)).toBe(false);
  expect(endsOf(t.m)).toHaveLength(1);
});

for (const path of ["normal", "stop", "preserve", "lost renewal"] as const) {
  test(`unfinished Run scrub takes priority over ${path}`, async () => {
    const t = fixture();
    const alias = join(t.m.dir, "outside-run.txt");
    const remove = CleanupDir.prototype.remove;
    const blocked = spyOn(CleanupDir.prototype, "remove").mockImplementation(function (
      this: CleanupDir,
      name,
    ) {
      if (name === "report.md") throw new Error("test unlink failure");
      return remove.call(this, name);
    });
    cleanup.push(() => blocked.mockRestore());
    t.script(`ln ../report.md '${alias}'; touch '${t.marker}'
${path === "normal" ? "" : "sleep 60"}
`);
    const w = t.runner();
    const run = w.as(() => w.r.take(t.handoff, performance.now(), () => {}));
    await until(() => existsSync(t.marker), 5000);
    if (path === "stop") w.stop.trigger();
    if (path === "preserve") w.stop.preserve();
    if (path === "lost renewal") t.m.gone = () => "work.run_gone";
    expect(await run).toBe(path === "stop" || path === "preserve" ? "quit" : "idle");
    expect(readFileSync(t.report, "utf8")).toContain(KEY);
    expect(readFileSync(alias, "utf8")).toContain(KEY);
    expect(kept.all(t.m.state)[0]?.end).toBeNull();
    expect(keyCleanupEntries(t.m.state)[0]).toMatchObject({ record: { process: null } });
    expect(existsSync(salvageOf(t.m))).toBe(false);
    expect(endsOf(t.m)).toEqual([]);
  }, 15000);
}

for (const key of ["removed setting", "missing", "replacement"] as const) {
  test(`${key} fails the interrupted Run and disposes of the folder unread`, async () => {
    const t = fixture();
    await crash(
      t,
      `printf '%s' "$ANTHROPIC_API_KEY" > "$CLAUDE_CONFIG_DIR/credential"
touch '${t.marker}'; sleep 60`,
    );
    const ref = `refs/hmu/run/${ID.toLowerCase()}`;
    await sh(url, ["update-ref", ref, head]);
    const index = indexPath(t.m.state, ID, "ended");
    mkdirSync(join(t.m.state, "index"), { recursive: true });
    writeFileSync(index, "unread Run indexes");
    if (key === "removed setting") {
      const catalog = loadCatalog(t.m.configDir);
      if (catalog === undefined || catalog.catalog.agents[0] === undefined)
        throw new Error("missing fixture catalog");
      delete catalog.catalog.agents[0].api_key;
      saveCatalog(t.m.configDir, catalog);
    } else if (key === "missing") {
      t.securityScript(
        'echo "The specified item could not be found in the keychain." >&2; exit 44',
      );
    } else {
      writeFileSync(t.value, "sk-test-replacement");
    }
    t.m.endGone = () => "work.run_gone";
    expect(await t.runner().pass()).toBe("idle");
    expect(existsSync(t.root)).toBe(false);
    expect(existsSync(t.note)).toBe(false);
    expect(existsSync(index)).toBe(false);
    expect(await sh(url, ["for-each-ref", "--format=%(refname)", ref])).toBe("");
    expect(budget(t.m.configDir, "fake-keyed", SETTING, Date.now()).off?.reason).toBe(
      "the agent's own folder could not be checked because the launch key is unavailable",
    );
    expect(existsSync(salvageOf(t.m))).toBe(false);
    expect(endsOf(t.m)[0]?.[1]).toEqual({
      failed: LAUNCH_KEY_UNAVAILABLE,
      key: "end-key",
      fence: 1,
    });
    expect(JSON.stringify([t.m.calls, t.m.said])).not.toContain(KEY);
  });
}

test("a subscription Run uses the ordinary kept-Run path without a note or lookup", async () => {
  const t = fixture();
  writeFileSync(t.program, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const w = t.runner(false);
  kept.keep(t.m.state, t.queued);
  expect(await w.pass()).toBe("idle");
  expect(endsOf(t.m)[0]?.[1].failed).toBe("the Runner stopped during the Run");
  expect(existsSync(t.lookups)).toBe(false);
  expect(existsSync(join(t.m.state, KEY_CLEANUP))).toBe(false);
});

test("a malformed cleanup note keeps its Run quarantined while another record is scrubbed", async () => {
  const t = fixture();
  await crash(t, `touch '${t.marker}'; sleep 60`);
  const corrupt = join(t.m.state, KEY_CLEANUP, "abc.json");
  writeFileSync(corrupt, "{");
  expect(await t.runner().pass()).toBe("idle");
  expect(existsSync(t.note)).toBe(false);
  expect(readFileSync(t.report, "utf8")).not.toContain(KEY);
  expect(readFileSync(corrupt, "utf8")).toBe("{");
  expect(endsOf(t.m)).toEqual([]);
});

test("a temporary catalog or security failure never switches recovery to discard", async () => {
  const t = fixture();
  await crash(t, `touch '${t.marker}'; sleep 60`);
  t.securityScript("exit 1");
  const w = t.runner();
  expect(await w.pass()).toBe("idle");
  expect(keyCleanupEntries(t.m.state)[0]).toMatchObject({ record: { discard: false } });
  expect(endsOf(t.m)).toEqual([]);
  expect(existsSync(t.report)).toBe(true);
  t.securityScript();
  expect(await w.pass()).toBe("idle");
  expect(endsOf(t.m)).toHaveLength(1);
});

test("an unresolved store keeps both the unread folder and its discard obligation", async () => {
  const t = fixture();
  await crash(t, `touch '${t.marker}'; sleep 60`);
  writeFileSync(t.value, "sk-test-replacement");
  const w = t.runner();
  const name = Object.keys(w.r.cfg.repos)[0];
  if (name === undefined) throw new Error("test store missing");
  const binding = w.r.cfg.repos[name];
  if (binding === undefined) throw new Error("test store missing");
  delete w.r.cfg.repos[name];
  expect(await w.pass()).toBe("idle");
  expect(keyCleanupEntries(t.m.state)[0]).toMatchObject({ record: { discard: true } });
  expect(existsSync(t.report)).toBe(true);
  expect(endsOf(t.m)).toEqual([]);
  w.r.cfg.repos[name] = binding;
  expect(await w.pass()).toBe("idle");
  expect(existsSync(t.root)).toBe(false);
  expect(existsSync(t.note)).toBe(false);
});

test("an unrelated path or symlinked scope is never read or modified by recovery", async () => {
  const t = fixture();
  const { record, group } = await crash(t, `touch '${t.marker}'; sleep 60`);
  const lookups = readFileSync(t.lookups, "utf8");
  const outside = join(t.m.dir, "outside");
  mkdirSync(outside);
  const file = join(outside, "report.md");
  writeFileSync(file, KEY);
  const w = t.runner();
  saveKeyCleanup(t.m.state, { ...record, folder: outside, discard: true });
  expect(await w.pass()).toBe("idle");
  expect(processStart(group.pid)).toBe(group.start);
  expect(readFileSync(file, "utf8")).toBe(KEY);
  expect(readFileSync(t.lookups, "utf8")).toBe(lookups);
  process.kill(-group.pgid, "SIGKILL");
  expect(await waitForKeyGroup(group.pgid)).toBe(true);
  saveKeyCleanup(t.m.state, { ...record, process: null });
  rmSync(t.scope, { recursive: true });
  symlinkSync(outside, t.scope);
  expect(await w.pass()).toBe("idle");
  expect(readFileSync(file, "utf8")).toBe(KEY);
  expect(readFileSync(t.lookups, "utf8")).toBe(lookups);
  expect(endsOf(t.m)).toEqual([]);
});

test("a checkout match blocks reuse without editing checkout files", async () => {
  const t = fixture();
  await crash(t, `touch '${t.marker}'; sleep 60`);
  const file = join(t.cwd, "verdict.json");
  writeFileSync(file, KEY);
  const w = t.runner();
  expect(await w.pass()).toBe("idle");
  expect(readFileSync(file, "utf8")).toBe(KEY);
  expect(existsSync(t.note)).toBe(true);
  expect(endsOf(t.m)).toEqual([]);
  rmSync(file);
  expect(await w.pass()).toBe("idle");
  expect(existsSync(t.note)).toBe(false);
});
