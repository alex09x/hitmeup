/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `prepareBatch` on real temporary repositories: the commits of the claimed entries
// are built one on top of the other from one base (never squashed); an entry that
// conflicts or is already contained leaves the chain with the single path's step and
// the entries after it are built on the previous remaining head; `prepareRuled`
// without `after` still prepares on the base.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { prepareBatch } from "../src/queue-batch-prepare.ts";
import { prepareRuled } from "../src/queue-job.ts";
import { forChecks, parseQueuePolicy } from "../src/queue-policy.ts";
import { Git } from "../src/runner-git.ts";

const dir = mkdtempSync(join(tmpdir(), "hmu-queue-batch-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const owner = { name: "Alex", email: "alex@example.com" };
type Obj = Record<string, unknown>;
const never = () => new Promise<string>(() => {});

interface Cand {
  /** Files the candidate writes, on top of the base. */
  files?: Record<string, string>;
  /** A commit that is already on the base (an older one). */
  contained?: boolean;
}

async function setup(name: string, cands: Cand[]) {
  const d = join(dir, name);
  mkdirSync(d);
  const g = new Git(["PATH", "HOME"], owner);
  const plain = async (cwd: string, list: string[]) =>
    Git.said(await g.run(cwd, undefined, list), list);
  const seed = join(d, "seed");
  mkdirSync(seed);
  const commit = async (files: Record<string, string>, m: string[]) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(seed, file), text);
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", ...m]);
  };
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  await commit({ "shared.txt": "one\n" }, ["-m", "first"]);
  const older = await plain(seed, ["rev-parse", "HEAD"]);
  await commit({ "NOTES.md": "x\n" }, ["-m", "second"]);
  const url = join(d, "origin.git");
  await plain(d, ["clone", "--quiet", "--bare", "--", seed, url]);
  const base = await plain(seed, ["rev-parse", "HEAD"]);
  const entries: Obj[] = [];
  for (const [i, c] of cands.entries()) {
    const n = i + 1;
    let head = older;
    let from = older;
    if (!c.contained) {
      from = base;
      await plain(seed, ["checkout", "--quiet", "-B", `cand${n}`, base]);
      await commit(c.files ?? {}, ["-m", `Page ${n}`, "-m", `Ticket: web#${n}`]);
      head = await plain(seed, ["rev-parse", "HEAD"]);
    }
    const ref = `refs/heads/hmu/web-${n}/r1`;
    await plain(seed, ["push", "--quiet", "--", url, `${head}:${ref}`]);
    entries.push({
      id: 10 + n,
      fence: 3,
      name: `web#${n}`,
      title: `Page ${n}`,
      ticket_id: `01HZTICKET${String(n).padStart(16, "0")}`,
      phase: "checking",
      author: owner,
      repo: { name: "web", url, base: "main" },
      profile: { name: "web", rev: 1, repo: "web", checks: [], timeout_s: 60 },
      source: { base: from, head, ref, conflicts: [] },
    });
  }
  const policy = parseQueuePolicy(
    "lander.json",
    JSON.stringify({
      agent_id: "A9",
      repo: "web",
      url,
      base: "main",
      profiles: { web: { rev: 1, sha256: work.profileDigest("web", 1, "web", [], 60) } },
      git_env: ["PATH", "HOME"],
    }),
    "A9",
  );
  const show = (rev: string, fmt: string) => plain(url, ["show", "-s", `--format=${fmt}`, rev]);
  return { base, url, entries, cfg: forChecks(policy), state: join(d, "state"), show, plain };
}

const batch = (s: Awaited<ReturnType<typeof setup>>, entries: Obj[], say: string[] = []) =>
  prepareBatch(
    s.state,
    s.cfg,
    "shop/lander",
    entries,
    never(),
    (t) => say.push(t),
    join(dir, "nc"),
  );

describe("prepareBatch", () => {
  test("four independent candidates become a continuous chain of four own commits", async () => {
    const s = await setup(
      "four",
      [1, 2, 3, 4].map((n) => ({ files: { [`p${n}.html`]: `${n}\n` } })),
    );
    const out = await batch(s, s.entries);
    expect(out.left).toEqual([]);
    expect(out.items.map((i) => i.entry.name)).toEqual(["web#1", "web#2", "web#3", "web#4"]);
    expect(out.items.map((i) => i.old)).toEqual([
      s.base,
      ...out.items.slice(0, 3).map((i) => i.head),
    ]);
    for (const [i, it] of out.items.entries()) {
      // One commit per Ticket: its only parent is `old`, and it has its own message.
      expect(await s.show(it.head, "%P")).toBe(it.old);
      expect(await s.show(it.head, "%B")).toContain(`Page ${i + 1}`);
      expect(await s.show(it.head, "%an")).toBe(owner.name);
      expect(await s.plain(s.url, ["rev-parse", it.ref])).toBe(it.head);
    }
    const last = out.items[3]?.head ?? "";
    expect(await s.plain(s.url, ["rev-list", "--count", `${s.base}..${last}`])).toBe("4");
    expect(new Set(out.items.map((i) => i.head)).size).toBe(4);
  }, 60_000);

  test("a conflicting candidate leaves with the single path's red; the next is built on the previous remaining head", async () => {
    const s = await setup("conflict", [
      { files: { "shared.txt": "one-a\n" } },
      { files: { "shared.txt": "one-b\n" } },
      { files: { "p3.html": "3\n" } },
    ]);
    const out = await batch(s, s.entries);
    expect(out.items.map((i) => i.entry.name)).toEqual(["web#1", "web#3"]);
    const [i1, i3] = out.items;
    expect(i1?.old).toBe(s.base);
    expect(i3?.old).toBe(i1?.head ?? "");
    expect(out.left.map((l) => l.entry.name)).toEqual(["web#2"]);
    const step = out.left[0]?.step ?? {};
    expect(step).toMatchObject({
      action: "red",
      why: "The candidate conflicts with the current base.",
    });
    // Conflict evidence needs `git merge-tree --write-tree` (git 2.38+); older git gives [].
    const [maj = 0, min = 0] = (await s.plain(s.url, ["--version"]))
      .replace(/^git version /, "")
      .split(".")
      .map(Number);
    if (maj > 2 || (maj === 2 && min >= 38))
      expect(JSON.stringify(step.conflicts)).toContain("shared.txt");
    // The same body as the single path gives for it on the head of the chain.
    const single = await prepareRuled(
      s.state,
      s.cfg,
      "shop/lander",
      s.entries[1] ?? {},
      never(),
      () => {},
      join(dir, "nc"),
      {},
      i1?.head,
    );
    expect(step).toEqual(single);
  }, 60_000);

  test("a contained candidate leaves the chain the same way", async () => {
    const s = await setup("contained", [
      { files: { "p1.html": "1\n" } },
      { contained: true },
      { files: { "p3.html": "3\n" } },
    ]);
    const out = await batch(s, s.entries);
    expect(out.items.map((i) => i.entry.name)).toEqual(["web#1", "web#3"]);
    expect(out.items[1]?.old).toBe(out.items[0]?.head ?? "");
    expect(out.left.map((l) => l.entry.name)).toEqual(["web#2"]);
    expect(out.left[0]?.step.action).toBe("contained");
  }, 60_000);
});

test("prepareRuled without `after` prepares on the base as before", async () => {
  const s = await setup("single", [{ files: { "p1.html": "1\n" } }]);
  const out = await prepareRuled(
    s.state,
    s.cfg,
    "shop/lander",
    s.entries[0] ?? {},
    never(),
    () => {},
    join(dir, "nc"),
  );
  expect(out.action).toBe("intent");
  expect(out.old).toBe(s.base);
}, 60_000);
