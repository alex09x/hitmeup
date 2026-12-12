/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run preserved (Stop.preserve) against a real server and a real git
// remote: its agent's whole process group is stopped (TERM, then KILL), its
// folder stays with the checkout, the report and every file the agent wrote,
// its resume record is written, its kept record stays with no end, and no end
// is sent. A plain SIGTERM stop still fails the Run and keeps nothing.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import { hashOf, type ResumeRecord, readResume } from "../src/saved-work.ts";
import { Harness } from "./harness.ts";
import {
  acpHolding,
  alive,
  folderOf,
  keptRecord,
  runIdOf,
  serve,
  streamHolding,
  until,
} from "./runner-preserve-support.ts";
import { agent, git, pass, point, shop, ticket } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";

setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

/** The Runner of shop/builder through a sniffer until `act` ends it; the requests sent and what it said. */
async function served(
  h: Harness,
  stop: Stop,
  act: (s: ReturnType<typeof sniffer>) => Promise<void>,
) {
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  try {
    const [done, said] = serve(h, stop);
    await act(s);
    await done;
    return { requests: s.requests(), said: said() };
  } finally {
    point(h, server);
    s.stop();
  }
}

const ends = (r: [string, string, string][]) =>
  r.filter(([m, p]) => m === "POST" && p.endsWith("/end"));

/** The resume record of the Run kept on this machine. */
function record(h: Harness): ResumeRecord {
  const read = readResume(folderOf(h, runIdOf(keptRecord(h))));
  if (read.kind !== "readable") throw new Error(`no readable resume record: ${read.kind}`);
  return read.record;
}

test("an ACP build Run preserved mid-agent keeps its folder, its record and its work, and sends no end", async () => {
  const h = await Harness.start();
  const origin = await acpHolding(h);
  const start = git(h.dir, ["--git-dir", origin, "rev-parse", "refs/heads/main"]);
  const stop = new Stop(false);
  const { requests, said } = await served(h, stop, async () => {
    await until(() => existsSync(join(h.dir, "held")));
    stop.preserve();
  });
  expect(said).toContain("preserved; its folder and its resume record stay");
  // c6: nothing ended the Run on the server.
  expect(ends(requests)).toEqual([]);
  // c7: its kept record stays, with no end.
  const k = keptRecord(h);
  expect(k).toBeDefined();
  expect(k?.end).toBeNull();
  // c1: the checkout and the agent's files stay in the Run's folder.
  const folder = folderOf(h, runIdOf(k));
  const tree = join(folder, "agent", "tree");
  expect(readFileSync(join(tree, "index.html"), "utf8")).toBe("<h1>web</h1>\n");
  expect(readFileSync(join(tree, "notes.txt"), "utf8")).toBe("notes\n");
  expect(readFileSync(join(tree, "README.md"), "utf8")).toBe("# web\nmore\n");
  // c2: and the report it wrote.
  expect(readFileSync(join(folder, "agent", "report.md"), "utf8")).toBe("half done\n");
  const r = record(h);
  // c3: the start commit and the head commit (the agent committed on top of it).
  expect(r.start_commit).toBe(start);
  expect(r.head_commit).toBe(git(tree, ["rev-parse", "HEAD"]));
  expect(r.head_commit).not.toBe(start);
  // c4: a content hash for each changed file; c5: the untracked ones listed too.
  const byPath = new Map(r.files.map((f) => [f.path, f.sha256]));
  expect([...byPath.keys()].sort()).toEqual(["README.md", "index.html", "notes.txt"]);
  for (const [path, sha] of byPath) expect(sha).toBe(hashOf(join(tree, path)));
  expect(git(tree, ["status", "--porcelain", "--", "notes.txt"])).toBe("?? notes.txt");
  expect(r.report).toEqual({
    path: "agent/report.md",
    sha256: hashOf(join(folder, "agent/report.md")),
  });
  expect(r.agent_complete).toBe(false);
  expect((await ticket(h)).state).not.toBe("review");
});

test("a preserve stops the agent's whole process group: TERM first, then KILL", async () => {
  const h = await Harness.start();
  await acpHolding(h);
  const stop = new Stop(false);
  let child = 0;
  await served(h, stop, async () => {
    await until(() => existsSync(join(h.dir, "held")));
    child = Number(readFileSync(join(h.dir, "child.pid"), "utf8").trim());
    expect(alive(child)).toBe(true);
    stop.preserve();
  });
  // c8: the agent was asked to end (it ignored it), and its group is gone, its child too.
  expect(readFileSync(join(h.dir, "term"), "utf8")).toContain("TERM");
  await until(() => !alive(child), 5000);
  expect(alive(child)).toBe(false);
});

test("a stream-json build Run is preserved the same way", async () => {
  const h = await Harness.start();
  const origin = await streamHolding(h);
  const start = git(h.dir, ["--git-dir", origin, "rev-parse", "refs/heads/main"]);
  const stop = new Stop(false);
  const { requests } = await served(h, stop, async () => {
    await until(() => existsSync(join(h.dir, "held")));
    stop.preserve();
  });
  // c9
  expect(ends(requests)).toEqual([]);
  expect(keptRecord(h)?.end).toBeNull();
  const folder = folderOf(h, runIdOf(keptRecord(h)));
  expect(readFileSync(join(folder, "agent", "tree", "index.html"), "utf8")).toBe("<h1>web</h1>\n");
  const r = record(h);
  expect(r.start_commit).toBe(start);
  expect(r.files.map((f) => f.path)).toEqual(["index.html"]);
  expect(r.report?.sha256).toBe(hashOf(join(folder, "agent/report.md")));
  expect(r.agent_complete).toBe(false);
});

test("a Run preserved after its agent finished marks the agent as complete", async () => {
  const h = await Harness.start();
  const bin = agent(
    h.dir,
    "agent-done",
    "echo '<h1>web</h1>' > index.html\nprintf 'all done\\n' > ../report.md",
  );
  // The checks of its result run long: the preserve comes while they run.
  await shop(h, bin, [["sh", "-c", `touch '${h.dir}/checking'; sleep 300`]]);
  const stop = new Stop(false);
  const { requests } = await served(h, stop, async () => {
    await until(() => existsSync(join(h.dir, "checking")));
    stop.preserve();
  });
  // c10
  expect(ends(requests)).toEqual([]);
  const r = record(h);
  expect(r.agent_complete).toBe(true);
  expect(r.files.map((f) => f.path)).toEqual(["index.html"]);
  const folder = folderOf(h, runIdOf(keptRecord(h)));
  expect(readFileSync(join(folder, "agent", "report.md"), "utf8")).toBe("all done\n");
});

test("a preserve that comes after the build ended its work, while a renewal waits, delivers that end", async () => {
  const h = await Harness.start();
  const bin = agent(h.dir, "agent-done", "echo '<h1>web</h1>' > index.html");
  // The checks wait for the test: the build ends while a renewal is held back.
  const wait = `touch '${h.dir}/checking'; while [ ! -f '${h.dir}/go' ]; do sleep 0.05; done`;
  await shop(h, bin, [["sh", "-c", wait]]);
  const stop = new Stop(false);
  let id = "";
  const { requests, said } = await served(h, stop, async (s) => {
    await until(() => existsSync(join(h.dir, "checking")));
    id = runIdOf(keptRecord(h));
    s.hold("/renew ");
    await until(() => s.holding());
    writeFileSync(join(h.dir, "go"), "");
    // The build ended its work: its folder went. Then the preserve, then the renewal's answer.
    await until(() => !existsSync(join(folderOf(h, id), "agent")));
    stop.preserve();
    s.release();
  });
  // The finished result is not thrown away: its end is sent, and nothing claims a preserve.
  const sent = ends(requests).filter(([, p]) => p.includes(`/runs/${id}/end`));
  expect(sent.length).toBe(1);
  const [, , body] = sent[0] ?? ["", "", "{}"];
  expect((JSON.parse(body) as Json).failed).toBeUndefined();
  expect(said).not.toContain("preserved");
  expect(readResume(folderOf(h, id)).kind).toBe("missing");
  expect((await ticket(h)).state).toBe("review");
});

test("a plain SIGTERM stop still ends the Run as failed and writes no resume record", async () => {
  const h = await Harness.start();
  const bin = agent(h.dir, "agent-wait", `touch '${h.dir}/started'; sleep 300`);
  await shop(h, bin, []);
  // A stop that listens to the signals, as the worker's own does.
  using stop = new Stop();
  let id = "";
  const { requests } = await served(h, stop, async () => {
    await until(() => existsSync(join(h.dir, "started")));
    id = runIdOf(keptRecord(h));
    process.kill(process.pid, "SIGTERM");
  });
  expect(stop.isPreserving).toBe(false);
  // c11: the Run's end is a failure, kept (a stopped Runner sends nothing more) ...
  expect(ends(requests)).toEqual([]);
  const why = "the Runner was stopped during the Run";
  expect((keptRecord(h)?.end as Json | null)?.failed).toBe(why);
  // c12: and nothing of it is saved.
  expect(readResume(folderOf(h, id)).kind).toBe("missing");
  expect(existsSync(join(folderOf(h, id), "agent"))).toBe(false);
  // ... and the next start sends it as it is (a Run it may take then does not wait).
  agent(h.dir, "agent-wait", "echo '<h1>web</h1>' > index.html");
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  try {
    await pass(h);
  } finally {
    point(h, server);
    s.stop();
  }
  const sent = ends(s.requests()).filter(([, p]) => p.includes(`/runs/${id}/end`));
  expect(sent.length).toBe(1);
  const [, , body] = sent[0] ?? ["", "", "{}"];
  expect((JSON.parse(body) as Json).failed).toBe(why);
});
