/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Failure } from "../src/failure.ts";
import { candidateShas, diffText, repoPlaces, ticketDiff } from "../src/ticket-diff.ts";

let dir = "";
let base = "";
let head = "";

function git(...args: string[]): string {
  const r = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.org",
      "-c",
      "commit.gpgSign=false",
      "-C",
      dir,
      ...args,
    ],
    { env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null" } },
  );
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "hmu-diff-"));
  git("init", "--quiet");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, "gone.txt"), "bye\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  writeFileSync(join(dir, "big.txt"), `${"x".repeat(99)}\n`.repeat(1000));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "new.txt"), "new\n");
  git("rm", "--quiet", "gone.txt");
  git("add", ".");
  git("commit", "--quiet", "-m", "head");
  head = git("rev-parse", "HEAD");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ticket = (c: unknown) => ({ name: "site#1", candidate: c });

test("a normal diff lists the files with their status and gives the patch", async () => {
  const d = await ticketDiff(ticket({ base_sha: base, head_sha: head }), [dir], 1 << 20);
  expect(d.truncated).toBe(false);
  expect(d.base_sha).toBe(base);
  const status = Object.fromEntries(d.files.map((f) => [f.path, f.status]));
  expect(status).toEqual({ "a.txt": "M", "big.txt": "A", "gone.txt": "D", "sub/new.txt": "A" });
  expect(d.patch).toContain("+two");
  expect(d.total_bytes).toBe(Buffer.byteLength(d.patch));
  expect(diffText(d)).toContain("M  a.txt");
});

test("the candidate is a Run id: its shas come from the Ticket's runs", async () => {
  const t = {
    name: "site#1",
    candidate: "run-2",
    runs: [
      { id: "run-1", base_sha: "x", head_sha: "y" },
      { id: "run-2", base_sha: base, head_sha: head },
    ],
  };
  const d = await ticketDiff(t, [dir], 1 << 20);
  expect(d.head_sha).toBe(head);
  const lost = await ticketDiff({ ...t, candidate: "run-9" }, [dir]).catch((x) => x);
  expect((lost as Failure).message).toContain("not among its runs");
});

/** Write a Runner config of `agent` in `project` under `cfg` with the given repos. */
function runnerConfig(cfg: string, project: string, agent: string, repos: object) {
  mkdirSync(join(cfg, "runner", project), { recursive: true });
  const body = { agent_id: `id-${agent}`, repos };
  writeFileSync(join(cfg, "runner", project, `${agent}.json`), JSON.stringify(body));
}

const cand = () => ticket({ base_sha: base, head_sha: head });

test("a project whose Runner config has a working folder is found, with no Runner copies", async () => {
  const cfg = mkdtempSync(join(tmpdir(), "hmu-cfg-"));
  try {
    runnerConfig(cfg, "site", "builder", {
      app: { url: "https://x.test/app.git", base: "main", folder: dir },
    });
    const places = repoPlaces([], cfg, "site", null);
    expect(places).toEqual([join(dir, ".git")]);
    const d = await ticketDiff(cand(), places, 1 << 20);
    expect(d.repo).toBe(join(dir, ".git"));
    expect(d.files_total).toBe(4);
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

test("a project whose Runner config binds a local bare repository is found", async () => {
  const cfg = mkdtempSync(join(tmpdir(), "hmu-cfg-"));
  const bare = join(cfg, "bare.git");
  try {
    const r = Bun.spawnSync(["git", "clone", "--quiet", "--bare", dir, bare], {
      env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    expect(r.exitCode).toBe(0);
    runnerConfig(cfg, "site", "builder", { app: { url: bare, base: "main" } });
    runnerConfig(cfg, "site", "lead", { app: { url: `file://${bare}`, base: "main" } });
    const places = repoPlaces([], cfg, "site", null);
    expect(places).toEqual([bare]); // named twice, listed once
    const d = await ticketDiff(cand(), places, 1 << 20);
    expect(d.repo).toBe(bare);
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

test("places come in order: given paths, Runner config stores, the current folder", () => {
  const cfg = mkdtempSync(join(tmpdir(), "hmu-cfg-"));
  try {
    runnerConfig(cfg, "site", "builder", { app: { url: "x", base: "main", folder: dir } });
    const places = repoPlaces(["/given/one"], cfg, "site", "/cwd");
    expect(places).toEqual(["/given/one", join(dir, ".git"), "/cwd"]);
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

test("remote-only entries, unreadable configs and non-repositories are skipped", () => {
  const cfg = mkdtempSync(join(tmpdir(), "hmu-cfg-"));
  try {
    runnerConfig(cfg, "site", "builder", {
      remote: { url: "https://x.test/r.git", base: "main" },
      plain: { url: "x", base: "main", folder: cfg },
    });
    writeFileSync(join(cfg, "runner", "site", "broken.json"), "{ not json");
    writeFileSync(join(cfg, "runner", "site", "notes.txt"), "hello");
    expect(repoPlaces([], cfg, "site", null)).toEqual([]);
    expect(repoPlaces([], cfg, "no-such-project", null)).toEqual([]);
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

test("the old Runner copies are not searched", () => {
  const cfg = mkdtempSync(join(tmpdir(), "hmu-cfg-"));
  try {
    mkdirSync(join(cfg, "runner-state", "site", "builder", "repos", "app.git"), {
      recursive: true,
    });
    expect(repoPlaces([], cfg, "site", null)).toEqual([]);
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

test("when no place holds the candidate the error lists every place and no Runner copy", async () => {
  const empty = mkdtempSync(join(tmpdir(), "hmu-empty-"));
  try {
    const places = ["/given/one", empty];
    const e = await ticketDiff(cand(), places).catch((x) => x);
    const m = (e as Failure).message;
    expect((e as Failure).errorCode).toBe("client.no_repository");
    for (const p of places) expect(m).toContain(p);
    expect(m).toContain("--repo PATH");
    expect(m).not.toMatch(/mirror|Runner's copy/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("a patch over the bound is cut, marked truncated, with its full size", async () => {
  const full = await ticketDiff(ticket({ base_sha: base, head_sha: head }), [dir], 1 << 20);
  const d = await ticketDiff(ticket({ base_sha: base, head_sha: head }), [dir], 1000);
  expect(d.truncated).toBe(true);
  expect(Buffer.byteLength(d.patch)).toBe(1000);
  expect(d.total_bytes).toBe(full.total_bytes);
  expect(d.files_total).toBe(4);
  expect(diffText(d)).toContain(`of ${full.total_bytes} bytes`);
});

test("a ticket with no candidate says so, before any git call", async () => {
  const e = await ticketDiff(ticket(null), [dir]).catch((x) => x);
  expect(e).toBeInstanceOf(Failure);
  expect((e as Failure).message).toContain("no candidate");
});

test("a sha that is not a full hex id is refused", () => {
  for (const bad of ["--output=/tmp/x", "HEAD", "abc", `${base}; ls`]) {
    expect(() => candidateShas(ticket({ base_sha: bad, head_sha: head }))).toThrow(/base_sha/);
    expect(() => candidateShas(ticket({ base_sha: base, head_sha: bad }))).toThrow(/head_sha/);
  }
});

test("with no repository holding the commits it fails and names where it looked", async () => {
  const none = join(dir, "does-not-exist");
  const other = mkdtempSync(join(tmpdir(), "hmu-empty-"));
  try {
    const e = await ticketDiff(ticket({ base_sha: base, head_sha: head }), [none, other]).catch(
      (x) => x,
    );
    expect(e).toBeInstanceOf(Failure);
    expect((e as Failure).errorCode).toBe("client.no_repository");
    expect((e as Failure).message).toContain(none);
    expect((e as Failure).message).toContain(other);
    const e2 = await ticketDiff(ticket({ base_sha: base, head_sha: head }), []).catch((x) => x);
    expect((e2 as Failure).message).toContain("no repository is known");
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});
