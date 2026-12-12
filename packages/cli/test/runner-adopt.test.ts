/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A handed-over build Run (kept record with no end, its agent detached in the
// Run's folder and named by a handover record of the current format) is
// adopted by the next pass of a Runner: the claim is renewed with the kept
// fence first, the agent is waited for and never started again, the folder
// stays as it was, and the agent's result is delivered with the kept end key
// and fence. An end that could not be sent is sent again with the same key. A
// Git remote away at the adoption does not fail the Run before its agent ends.
// A folder that does not note its checkout's start is kept as a carry-over.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { NO_START } from "../src/runner-adopt.ts";
import { START_FILE } from "../src/runner-recover.ts";
import { FOLDER, listSalvaged, salvageRoot } from "../src/salvage.ts";
import { Harness } from "./harness.ts";
import {
  agentCommit,
  atAgentDate,
  finishing,
  type HandedOver,
  handOver,
  killAll,
  listing,
  starts,
} from "./runner-adopt-support.ts";
import { alive, keptRecord, until } from "./runner-preserve-support.ts";
import { endsOf, resumePass } from "./runner-resume-support.ts";
import { git, pass, point, results, ticket } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";

setDefaultTimeout(120_000);
afterEach(killAll);

type Json = Record<string, unknown>;

const fenceOf = (k: Json) => ((k.handoff as Json).run as Json).fence;

/** The body of the one end Run `p` sent; fails the test when there is not exactly one. */
function theEnd(p: HandedOver, r: [string, string, string][]): Json {
  const sent = endsOf(r).filter(([path]) => path.includes(`/runs/${p.id}/end`));
  expect(sent.length).toBe(1);
  return (sent[0] as [string, Json])[1];
}

/** The text of file `path` in commit `head` of the project's repository. */
const blob = (h: Harness, p: HandedOver, head: string, path: string) =>
  git(h.dir, ["--git-dir", p.origin, "show", `${head}:${path}`]);

/** A Run handed over with an agent that has ended (its exit file is there). */
async function ended(h: Harness, checks: unknown[] = []): Promise<HandedOver> {
  const p = await handOver(h, finishing(h), { checks });
  await until(() => existsSync(p.rec.files.exit));
  return p;
}

test("a handed-over Run whose agent ended is delivered by the next pass with the agent's result; the agent is not started again and the folder stays as it was", async () => {
  const h = await Harness.start();
  // The check lists the agent folder as the Run finds it after the adoption.
  const during = join(h.dir, "during");
  const p = await ended(h, [["sh", "-c", listing(h, during)]]);
  writeFileSync(join(h.dir, "folder"), p.folder);
  // The agent committed its work in its checkout before the adoption: that commit is its HEAD.
  const made = agentCommit(h);
  const checkout = join(p.folder, "agent", "tree");
  expect(git(h.dir, ["-C", checkout, "rev-parse", "HEAD"])).toBe(made.commit);
  // The change the agent's commit makes on the commit its checkout started from.
  const madeChange = git(h.dir, [
    "-C",
    checkout,
    "diff",
    "--name-status",
    `${made.commit}^`,
    made.commit,
  ]);
  expect(madeChange).toContain("after.txt");
  const before = join(h.dir, "before");
  const listed = Bun.spawnSync(["sh", "-c", listing(h, before)]);
  expect(listed.exitCode).toBe(0);
  expect(starts(h)).toBe(1);
  const { code, said, requests } = await atAgentDate(h, () => resumePass(h, finishing(h)));
  expect(code).toBe(EXIT_OK);
  expect(said).toContain("handed over earlier; its agent is adopted in its folder");
  // c1: the Run ends with the agent's result, with the kept end key and fence.
  const end = theEnd(p, requests);
  expect(end.failed).toBeUndefined();
  expect(end.key).toBe(p.kept.end_key);
  expect(end.fence).toBe(fenceOf(p.kept));
  expect(String(end.report)).toContain("all done");
  expect((await ticket(h)).state).toBe("review");
  // c2: the Run's ref on the remote is the very commit the agent made in its checkout before
  // the adoption (it made it under the project's author with the Ticket's message, as the
  // rules of a Run's result ask), and the end names it.
  const head = String((end.result as Json).head_sha);
  const ref = String(((p.kept.handoff as Json).run as Json).ref);
  expect(results(p.origin)).toContainEqual([ref, made.commit]);
  expect(git(h.dir, ["--git-dir", p.origin, "rev-parse", ref])).toBe(made.commit);
  expect(head).toBe(made.commit);
  const pushed = (args: string[]) => git(h.dir, ["--git-dir", p.origin, ...args]);
  expect(pushed(["rev-parse", `${head}^{tree}`])).toBe(made.tree);
  expect(pushed(["show", "-s", "--format=%P", head])).toBe(String((end.result as Json).base_sha));
  expect(pushed(["diff", "--name-status", `${head}^`, head])).toBe(madeChange);
  expect(pushed(["show", "-s", "--format=%an", head])).toBe("Test Owner");
  expect(blob(h, p, head, "after.txt")).toBe("written after");
  expect(blob(h, p, head, "before.txt")).toBe("written before");
  // c3: the agent program did not start again.
  expect(starts(h)).toBe(1);
  // c4: every file of the agent folder was there, unchanged, when the Run went on past the agent.
  const was = readFileSync(before, "utf8");
  expect(was).toContain("./tree/before.txt");
  expect(was).toContain("./tree/after.txt");
  expect(was).toContain("./agent/handover.json");
  expect(readFileSync(during, "utf8")).toBe(was);
  expect(keptRecord(h)).toBeUndefined();
});

test("main moved while the adopted agent worked: its files are taken on its checkout's start and merged onto main as it is now, nothing of main is dropped", async () => {
  const h = await Harness.start();
  const p = await ended(h);
  const started = git(h.dir, ["--git-dir", p.origin, "rev-parse", "main"]);
  // Main moves on from A to B: a file added and a file changed the agent never saw.
  const seed = join(h.dir, "seed");
  writeFileSync(join(seed, "news.txt"), "added on main\n");
  writeFileSync(join(seed, "README.md"), "# web, changed on main\n");
  git(seed, ["add", "--all"]);
  git(seed, ["commit", "--quiet", "-m", "main moves on"]);
  git(seed, ["push", "--quiet", "--", p.origin, "HEAD:refs/heads/main"]);
  const moved = git(h.dir, ["--git-dir", p.origin, "rev-parse", "main"]);
  expect(moved).not.toBe(started);
  const { code, requests } = await resumePass(h, finishing(h));
  expect(code).toBe(EXIT_OK);
  const end = theEnd(p, requests);
  expect(end.failed).toBeUndefined();
  const result = end.result as Json;
  const head = String(result.head_sha);
  expect(result.base_sha).toBe(moved);
  expect(git(h.dir, ["--git-dir", p.origin, "show", "-s", "--format=%P", head])).toBe(moved);
  // B's work stays, and the agent's work is on top of it.
  expect(blob(h, p, head, "news.txt")).toBe("added on main");
  expect(blob(h, p, head, "README.md")).toBe("# web, changed on main");
  expect(blob(h, p, head, "after.txt")).toBe("written after");
  expect(blob(h, p, head, "before.txt")).toBe("written before");
  const change = git(h.dir, ["--git-dir", p.origin, "diff", "--name-only", moved, head]);
  expect(change.split("\n").sort()).toEqual(["after.txt", "before.txt"]);
  expect(starts(h)).toBe(1);
});

test("the claim of a Run whose agent still runs is renewed with the kept fence before the wait for the agent, and its end carries the kept key and fence", async () => {
  const h = await Harness.start();
  const p = await handOver(h, finishing(h, true));
  await until(() => existsSync(join(h.dir, "adopt-held")));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  try {
    s.hold("/renew ");
    const running = pass(h);
    await until(() => s.holding());
    const mine = (what: string) =>
      s.requests().filter(([, path]) => path.includes(`/runs/${p.id}/${what}`));
    // c5: the renewal waits at the server's door with the kept fence, and the wait for
    // the agent has not begun: nothing is said of it and no activity is sent.
    const [renewal] = mine("renew");
    expect((JSON.parse(renewal?.[2] ?? "{}") as Json).fence).toBe(fenceOf(p.kept));
    expect(mine("activity")).toEqual([]);
    expect(h.out.text).not.toContain("its agent is adopted");
    expect(alive(p.rec.pid)).toBe(true);
    s.release();
    // The wait began: the adoption says where the agent's activity comes from.
    await until(() => mine("activity").length > 0);
    expect(alive(p.rec.pid)).toBe(true);
    writeFileSync(join(h.dir, "go"), "");
    const [code] = await running;
    expect(code).toBe(EXIT_OK);
    // c6, c7: one end once the agent finished, with the key and the fence of the kept record.
    const end = theEnd(p, s.requests());
    expect(end.failed).toBeUndefined();
    expect(end.key).toBe(p.kept.end_key);
    expect(end.fence).toBe(fenceOf(p.kept));
    expect(blob(h, p, String((end.result as Json).head_sha), "after.txt")).toBe("written after");
    expect(starts(h)).toBe(1);
    expect((await ticket(h)).state).toBe("review");
  } finally {
    point(h, server);
    s.stop();
  }
});

test("an end that failed to send while the server could not be reached is sent again by the next pass with the same key", async () => {
  const h = await Harness.start();
  const p = await ended(h);
  // The first pass adopts the agent, pushes the result, and its end gets no answer.
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  let first: [number, string];
  let cut: Json[];
  try {
    s.cut(`/runs/${p.id}/end`);
    first = await pass(h);
    // The end the first pass sent, with its body, though the server never got it.
    cut = endsOf(s.requests())
      .filter(([path]) => path.includes(`/runs/${p.id}/end`))
      .map(([, body]) => body);
  } finally {
    point(h, server);
    s.stop();
  }
  expect(first[0]).not.toBe(EXIT_OK);
  expect(cut.length).toBeGreaterThanOrEqual(1);
  const firstKey = (cut[0] as Json).key;
  expect(firstKey).toBe(p.kept.end_key);
  for (const b of cut) expect(b.key).toBe(firstKey);
  expect((cut[0] as Json).result).toBeDefined();
  const k = keptRecord(h) as Json;
  expect((k.end as Json).result).toBeDefined();
  expect(k.end_key).toBe(firstKey);
  // c14: the next pass sends that end again, with the key the first request had, and starts no agent.
  const second = await resumePass(h, finishing(h));
  expect(second.code).toBe(EXIT_OK);
  const end = theEnd(p, second.requests);
  expect(end.key).toBe(firstKey);
  expect(end.result).toEqual((cut[0] as Json).result);
  expect(end.fence).toBe(fenceOf(p.kept));
  expect(end.failed).toBeUndefined();
  expect(starts(h)).toBe(1);
  expect((await ticket(h)).state).toBe("review");
});

test("a Git remote that cannot be reached when the agent is adopted does not fail the Run: the agent is waited for in its folder first", async () => {
  const h = await Harness.start();
  const p = await handOver(h, finishing(h, true));
  await until(() => existsSync(join(h.dir, "adopt-held")));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  const away = `${p.origin}.away`;
  try {
    renameSync(p.origin, away);
    const running = pass(h);
    const mine = (what: string) =>
      s.requests().filter(([, path]) => path.includes(`/runs/${p.id}/${what}`));
    // The wait for the agent begins with the remote away: no Git step comes before it.
    await until(() => mine("activity").length > 0);
    expect(alive(p.rec.pid)).toBe(true);
    expect(existsSync(join(p.folder, "agent", "tree", "before.txt"))).toBe(true);
    expect(mine("end")).toEqual([]);
    // The remote is back by the time the agent ends: the Run is delivered as usual.
    renameSync(away, p.origin);
    writeFileSync(join(h.dir, "go"), "");
    const [code] = await running;
    expect(code).toBe(EXIT_OK);
    const end = theEnd(p, s.requests());
    expect(end.failed).toBeUndefined();
    expect(end.key).toBe(p.kept.end_key);
    expect(blob(h, p, String((end.result as Json).head_sha), "after.txt")).toBe("written after");
    expect(starts(h)).toBe(1);
  } finally {
    if (existsSync(away)) renameSync(away, p.origin);
    point(h, server);
    s.stop();
  }
});

test("a handover whose folder does not note its checkout's start is not adopted on a guessed base: the folder is kept as a carry-over and the Run ends failed naming it", async () => {
  const h = await Harness.start();
  const p = await ended(h);
  // A worker that noted no start handed this Run over.
  rmSync(join(p.folder, "agent", START_FILE));
  const { code, said, requests } = await resumePass(h, finishing(h));
  expect(code).toBe(EXIT_OK);
  expect(said).toContain(`not adopted: ${NO_START}`);
  expect(said).not.toContain("its agent is adopted");
  // Nothing was taken from the folder and nothing pushed: the Run ends failed with the kept key.
  const end = theEnd(p, requests);
  expect(end.result).toBeUndefined();
  expect(end.key).toBe(p.kept.end_key);
  expect(end.fence).toBe(fenceOf(p.kept));
  expect(results(p.origin)).toEqual([]);
  // The folder is in the salvage folder, untouched, as the carry-over of the Ticket, and the end names it.
  const entries = listSalvaged(salvageRoot(h.configDir()));
  expect(entries.length).toBe(1);
  const entry = entries[0] as (typeof entries)[number];
  expect(entry.note?.reason).toBe(NO_START);
  expect(entry.note?.subject).toBe(p.ticket);
  expect(String(end.failed)).toContain(entry.dir);
  expect(existsSync(p.folder)).toBe(false);
  const tree = join(entry.dir, FOLDER, "agent", "tree");
  expect(readFileSync(join(tree, "after.txt"), "utf8")).toBe("written after\n");
  expect(readFileSync(join(tree, "before.txt"), "utf8")).toBe("written before\n");
  expect(starts(h)).toBe(1);
  expect(keptRecord(h)).toBeUndefined();
});
