/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The server's explicit run_gone answer for a kept build Run (handed over,
// preserved, or ended with its end refused): the adopted agent's group is
// stopped, no end is sent now or later, the kept record is removed, and the
// Run's folder with its files is a carry-over of the Ticket in the salvage
// folder, shown in `hmu worker status`. A server that cannot be reached for
// longer than the lease is no lost claim: the agent runs on until the gone
// answer arrives, and the Ticket's next Run takes the saved checkout.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { FOLDER, listSalvaged, salvageRoot } from "../src/salvage.ts";
import { RESUME_FILE } from "../src/saved-work.ts";
import { workerStatus } from "../src/worker-cmd.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import {
  agentCommit,
  cleanUp,
  finishing,
  gatedRunner,
  handOver,
  starts,
} from "./runner-adopt-support.ts";
import { alive, keptRecord, until } from "./runner-preserve-support.ts";
import {
  continuing,
  endsOf,
  preserveRun,
  resumePass,
  said as saidFile,
} from "./runner-resume-support.ts";
import { configureSalvage, pass, point, ticket } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";

setDefaultTimeout(120_000);
afterEach(cleanUp);

type Json = Record<string, unknown>;

/** The server's lease of a claim (ms). */
const LEASE = 600_000;
const MINUTE = 60_000;

/** The agent's own time limit: far beyond any wait of these tests. */
const AGENT_LIMIT = 3 * 60 * MINUTE;

/** The Ticket is moved on: the server retires the Run, and its renewal is answered run_gone. */
const moveOn = (h: Harness) => ok(h, ["-p", "shop", "ticket", "move", "site#1", "ready"]);

/** A Run handed over with its agent waiting for `go`, and a gated Runner of one pass that renewed once. */
async function adopting(h: Harness, gate: boolean | "committed" = true) {
  const p = await handOver(h, finishing(h, gate), { timeoutMs: AGENT_LIMIT });
  await until(() => existsSync(join(h.dir, "adopt-held")));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  const renewals = () =>
    s.requests().filter(([m, path]) => m === "POST" && path.endsWith(`/runs/${p.id}/renew`)).length;
  const r = gatedRunner(h);
  await until(() => r.waiting());
  expect(renewals()).toBe(1);
  const tick = async (sent = renewals) => {
    const n = sent();
    r.step();
    await until(() => sent() > n && r.waiting());
    return h.clock.nowMs();
  };
  const close = () => {
    point(h, server);
    s.stop();
  };
  return { p, s, r, tick, close };
}

/** The ends the requests sent for Run `id`. */
const endsFor = (r: [string, string, string][], id: string) =>
  endsOf(r).filter(([path]) => path.includes(`/runs/${id}/end`));

/** Whether the process group `pgid` still has a process. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** What `git <args>` prints in checkout `dir`. */
function git(dir: string, ...args: string[]): string {
  const out = Bun.spawnSync(["git", "-C", dir, ...args]);
  if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr.toString()}`);
  return out.stdout.toString().trim();
}

/** `hmu worker status --text`. */
async function statusText(h: Harness): Promise<string> {
  const env = h.env();
  const out: string[] = [];
  env.out = (t) => out.push(t);
  await workerStatus(env, true);
  return out.join("");
}

test("a run_gone at the periodic renewal of an adopted Run stops its agent's group, sends no end now or later, removes the record and keeps the folder as a carry-over", async () => {
  const h = await Harness.start();
  // The agent made its result commit before the Run was lost, and holds after it.
  const a = await adopting(h, "committed");
  try {
    expect(alive(a.p.rec.pid)).toBe(true);
    await moveOn(h);
    a.r.step();
    await a.r.done;
    // c1: the agent's process and its group are stopped.
    expect(alive(a.p.rec.pid)).toBe(false);
    expect(groupAlive(a.p.rec.pgid)).toBe(false);
    expect(a.r.said()).toContain("the Ticket was moved or taken");
    expect(a.r.said()).toContain("nothing is sent");
    // c2: no end for the old Run at that time.
    expect(endsFor(a.s.requests(), a.p.id)).toEqual([]);
    // c4: the kept record is gone.
    expect(keptRecord(h)).toBeUndefined();
    // c5: the Run's folder, the agent's files and the result commit are in the salvage folder.
    expect(existsSync(a.p.folder)).toBe(false);
    const entries = listSalvaged(salvageRoot(h.configDir()));
    expect(entries.length).toBe(1);
    const entry = entries[0] as (typeof entries)[number];
    const tree = join(entry.dir, FOLDER, "agent", "tree");
    expect(readFileSync(join(tree, "before.txt"), "utf8")).toBe("written before\n");
    expect(existsSync(join(entry.dir, FOLDER, "agent", "report.md"))).toBe(true);
    expect(existsSync(join(entry.dir, FOLDER, RESUME_FILE))).toBe(true);
    // The result commit is in the saved checkout, with the agent's file in its tree.
    const result = agentCommit(h).commit;
    expect(git(tree, "cat-file", "-t", result)).toBe("commit");
    expect(git(tree, "rev-parse", "HEAD")).toBe(result);
    expect(git(tree, "log", "-1", "--format=%s")).toBe("Write the page");
    expect(git(tree, "show", `${result}:after.txt`)).toBe("written after");
    // c6: the note names the run id, the Ticket and the reason.
    expect(entry.note?.run_id).toBe(a.p.id);
    expect(entry.note?.subject).toBe(a.p.ticket);
    expect(entry.note?.reason).toContain("gone");
    // c7: `hmu worker status` lists the carry-over.
    const status = await statusText(h);
    expect(status).toContain("carry-overs: 1");
    expect(status).toContain(`run ${a.p.id}`);
    expect(status).toContain(join(entry.dir, FOLDER));
  } finally {
    a.close();
  }
  // c3: a later pass sends no end for the old Run, and the Ticket's next Run takes the carry-over.
  cleanUp();
  const second = await resumePass(h, continuing(h));
  expect(second.code).toBe(EXIT_OK);
  expect(endsFor(second.requests, a.p.id)).toEqual([]);
  // The saved checkout holds the result commit and the report: no agent starts, the new Run delivers.
  const fresh = endsOf(second.requests);
  expect(fresh.length).toBe(1);
  expect((fresh[0] as [string, Json])[1].failed).toBeUndefined();
  expect(saidFile(h, "started")).toBeUndefined();
});

test("a run_gone at the end call of an agent that finished first sends no second end and keeps the work as a carry-over the next Run takes", async () => {
  const h = await Harness.start();
  const p = await handOver(h, finishing(h));
  await until(() => existsSync(p.rec.files.exit));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  let code: number;
  try {
    // The end waits at the server's door while the Ticket is moved on.
    s.hold(`/runs/${p.id}/end`);
    const running = pass(h);
    await until(() => s.holding());
    await moveOn(h);
    s.release();
    [code] = await running;
  } finally {
    point(h, server);
    s.stop();
  }
  expect(code).toBe(EXIT_OK);
  // c8: one end only, the one that was answered run_gone; no second end later.
  expect(endsFor(s.requests(), p.id).length).toBe(1);
  expect(keptRecord(h)).toBeUndefined();
  // c9: the work is a carry-over, with a resume record that says the agent was done.
  const entries = listSalvaged(salvageRoot(h.configDir()));
  expect(entries.length).toBe(1);
  const entry = entries[0] as (typeof entries)[number];
  expect(entry.note?.run_id).toBe(p.id);
  expect(entry.note?.reason).toContain("gone");
  const saved = join(entry.dir, FOLDER);
  expect(readFileSync(join(saved, "agent", "tree", "after.txt"), "utf8")).toBe("written after\n");
  expect(readFileSync(join(saved, "agent", "tree", "before.txt"), "utf8")).toBe("written before\n");
  expect(JSON.parse(readFileSync(join(saved, RESUME_FILE), "utf8")).agent_complete).toBe(true);
  // The result commit is in the saved checkout.
  const result = agentCommit(h).commit;
  const savedTree = join(saved, "agent", "tree");
  expect(git(savedTree, "cat-file", "-t", result)).toBe("commit");
  expect(git(savedTree, "rev-parse", "HEAD")).toBe(result);
  expect(existsSync(p.folder)).toBe(false);
  // A later pass sends nothing for the old Run; the Ticket's next Run takes the saved work
  // (its agent had finished: none is started) and delivers it with its own key.
  const later = await resumePass(h, finishing(h));
  expect(later.code).toBe(EXIT_OK);
  expect(endsFor(later.requests, p.id)).toEqual([]);
  const fresh = endsOf(later.requests);
  expect(fresh.length).toBe(1);
  expect((fresh[0] as [string, Json])[1].key).not.toBe(p.kept.end_key);
  expect(starts(h)).toBe(1);
});

test("a run_gone at the end call whose folder could not be kept is remembered: the next pass keeps the folder and never sends that end again", async () => {
  const h = await Harness.start();
  const p = await handOver(h, finishing(h));
  configureSalvage(h.configDir(), { salvage_retry_minutes: 1 });
  await until(() => existsSync(p.rec.files.exit));
  const root = salvageRoot(h.configDir());
  // The salvage folder cannot be made: a file stands in its place.
  mkdirSync(dirname(root), { recursive: true });
  writeFileSync(root, "in the way");
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  try {
    s.hold(`/runs/${p.id}/end`);
    const running = pass(h);
    await until(() => s.holding());
    await moveOn(h);
    s.release();
    await running;
  } finally {
    point(h, server);
    s.stop();
  }
  // The folder and the record stay, and the record says the server answered run_gone.
  expect(existsSync(p.folder)).toBe(true);
  expect(keptRecord(h)?.gone).toBe(true);
  expect(endsFor(s.requests(), p.id).length).toBe(1);
  expect(listSalvaged(root)).toEqual([]);
  // The way is cleared: the next pass keeps the folder, without a second end for the Run.
  rmSync(root, { force: true });
  h.clock.advance(60_000);
  const again = sniffer(h.srv.url);
  const back = point(h, again.url);
  try {
    const [code] = await pass(h);
    expect(code).toBe(EXIT_OK);
  } finally {
    point(h, back);
    again.stop();
  }
  expect(endsFor(again.requests(), p.id)).toEqual([]);
  expect(keptRecord(h)).toBeUndefined();
  expect(existsSync(p.folder)).toBe(false);
  const entries = listSalvaged(root);
  expect(entries.length).toBe(1);
  expect((entries[0] as (typeof entries)[number]).note?.run_id).toBe(p.id);
});

test("a run_gone at the renewal of a preserved Run leaves it stopped: no agent starts, no end, its folder is a carry-over", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  await moveOn(h);
  const { code, said, requests } = await resumePass(h, continuing(h));
  expect(code).toBe(EXIT_OK);
  expect(said).toContain("gone; nothing is sent");
  // c10: the agent was not started again, and nothing was sent for the Run.
  expect(saidFile(h, "started")).toBeUndefined();
  expect(endsFor(requests, p.id)).toEqual([]);
  expect(keptRecord(h)).toBeUndefined();
  expect(existsSync(p.folder)).toBe(false);
  const entries = listSalvaged(salvageRoot(h.configDir()));
  expect(entries.length).toBe(1);
  const entry = entries[0] as (typeof entries)[number];
  expect(entry.note?.run_id).toBe(p.id);
  expect(readFileSync(join(entry.dir, FOLDER, "agent", "tree", "before.txt"), "utf8")).toBe(
    "written before\n",
  );
});

test("a server that cannot be reached for longer than the lease keeps the adopted agent running until the gone answer arrives; the next Run reuses the saved checkout and delivers once", async () => {
  const h = await Harness.start();
  const a = await adopting(h);
  let ends: [string, Json][] = [];
  try {
    const tried = () => a.s.requests().length;
    a.s.cut("/v1/");
    const start = h.clock.nowMs();
    // c11: past the lease, the agent still runs and nothing is said of a stop.
    while (h.clock.nowMs() - start < LEASE + 2 * MINUTE) {
      await a.tick(tried);
      expect(alive(a.p.rec.pid)).toBe(true);
    }
    expect(h.clock.nowMs() - start).toBeGreaterThan(LEASE);
    expect(a.r.said()).not.toContain("stopped");
    expect((keptRecord(h) as Json).end).toBeNull();
    // The server is back: its answer is run_gone, and only now the agent is stopped.
    a.s.cut(undefined);
    a.r.step();
    await a.r.done;
    expect(alive(a.p.rec.pid)).toBe(false);
    expect(a.r.said()).toContain("nothing is sent");
    expect(keptRecord(h)).toBeUndefined();
    ends = endsOf(a.s.requests());
  } finally {
    a.close();
  }
  cleanUp();
  // The next pass: the old Run is retired by the claim, and the Ticket's new Run takes the carry-over.
  const body = [
    `touch '${h.dir}/started'`,
    `while [ ! -f '${h.dir}/go2' ]; do sleep 0.05; done`,
    continuing(h),
  ].join("\n");
  const running = resumePass(h, body);
  await until(() => existsSync(join(h.dir, "started")));
  const fresh = keptRecord(h) as Json;
  const freshId = String(((fresh.handoff as Json).run as Json).id);
  expect(freshId).not.toBe(a.p.id);
  writeFileSync(join(h.dir, "go2"), "");
  const second = await running;
  expect(second.code).toBe(EXIT_OK);
  // c12: the saved checkout is reused: a copy of the saved folder continues as the new Run's folder.
  expect(second.said).not.toContain("fresh checkout");
  expect(saidFile(h, "prompt")).toContain("Continue the earlier work");
  const entries = listSalvaged(salvageRoot(h.configDir()));
  expect(entries.length).toBe(1);
  expect(entries[0]?.note?.used_by).toBe(freshId);
  expect(entries[0]?.note?.notes.some((n) => n.text.includes("a copy of its folder"))).toBe(true);
  // c13: the restarted agent finds the file the old Run's agent wrote.
  expect(saidFile(h, "found")).toBe("written before\n");
  expect(starts(h)).toBe(1);
  // c14: exactly one end call in the whole scenario.
  const all = [...ends, ...endsOf(second.requests)];
  expect(all.length).toBe(1);
  // c15: it is the new Run's, with the new Run's key and fence.
  const [path, body2] = all[0] as [string, Json];
  expect(path).toContain(`/runs/${freshId}/end`);
  expect(body2.key).toBe(fresh.end_key);
  expect(body2.key).not.toBe(a.p.kept.end_key);
  expect(body2.fence).toBe(((fresh.handoff as Json).run as Json).fence);
  expect(body2.failed).toBeUndefined();
  expect((await ticket(h)).state).toBe("review");
});

test("a salvage that fails keeps the Run's folder and record: nothing is deleted, and a later pass keeps the work once the failure is gone", async () => {
  const h = await Harness.start();
  const p = await handOver(h, finishing(h));
  configureSalvage(h.configDir(), { salvage_retry_minutes: 1 });
  await until(() => existsSync(p.rec.files.exit));
  // The salvage folder cannot be made: a plain file is in its place.
  const root = salvageRoot(h.configDir());
  mkdirSync(dirname(root), { recursive: true });
  writeFileSync(root, "blocked");
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  let said: string;
  try {
    s.hold(`/runs/${p.id}/end`);
    const running = pass(h);
    await until(() => s.holding());
    await moveOn(h);
    s.release();
    [, said] = await running;
  } finally {
    point(h, server);
    s.stop();
  }
  expect(said).toContain("salvage attempt 1 of 5 failed");
  // The folder, its files and the record are as they were.
  const tree = join(p.folder, "agent", "tree");
  expect(existsSync(p.folder)).toBe(true);
  expect(readFileSync(join(tree, "before.txt"), "utf8")).toBe("written before\n");
  expect(git(tree, "cat-file", "-t", agentCommit(h).commit)).toBe("commit");
  expect(keptRecord(h)).toBeDefined();
  // The failure gone, a later pass asks again and keeps the work as a carry-over.
  rmSync(root);
  h.clock.advance(60_000);
  const later = await resumePass(h, finishing(h));
  expect(later.code).toBe(EXIT_OK);
  expect(listSalvaged(root).map((e) => e.note?.run_id)).toContain(p.id);
  expect(existsSync(p.folder)).toBe(false);
});
