/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Prepare of a GitHub link (src/worker-intake-github.ts) against a fake GitHub
// API and a bare repository as its remote: the clone found by its origin, the
// folder proposed when there is none, the main clone among worktrees, the
// landing mode the rules suggest, and the workspace folders setting.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Env } from "../src/env.ts";
import { run as hmu } from "../src/program.ts";
import { type IntakeOptions, intake, type Run } from "../src/worker-intake.ts";
import { type FakeGithub, fakeGh, git, startFakeGithub } from "./fake-github.ts";

const root = mkdtempSync(join(tmpdir(), "hmu-intake-gh-"));
const U = ["-c", "user.name=T", "-c", "user.email=t@example.org"];
let gh: FakeGithub;
let ghBin: string;
const link = "https://github.com/Acme/Widgets";

beforeAll(() => {
  gh = startFakeGithub("acme/widgets");
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "--quiet", "-b", "main");
  writeFileSync(join(seed, "README.md"), "# Widgets\n");
  git(seed, "add", ".");
  git(seed, ...U, "commit", "--quiet", "-m", "first");
  git(seed, "push", "--quiet", gh.remote, "main");
  ghBin = fakeGh(root, "tok");
});
afterAll(() => {
  gh.stop();
  rmSync(root, { recursive: true, force: true });
});

const answering: Run = async () => ({ text: '{"name":"Widgets","description":"Widgets."}' });
let n = 0;
/** A fresh workspace folder. */
const workspace = () => {
  const d = join(root, `ws${n++}`);
  mkdirSync(d);
  return d;
};
const options = (folders: string[], extra: IntakeOptions = {}): IntakeOptions => ({
  folders,
  apiBase: gh.apiBase,
  gh: ghBin,
  cloneUrl: () => pathToFileURL(gh.remote).href,
  ...extra,
});
/** A clone of the remote in `dir`, its origin named as `origin` (as on a machine that cloned from GitHub). */
const clone = (dir: string, origin: string) => {
  git(root, "clone", "--quiet", gh.remote, dir);
  git(dir, "remote", "set-url", "origin", origin);
};
const answer = async (folders: string[], extra?: IntakeOptions) => {
  const r = await intake(link, answering, undefined, options(folders, extra));
  if (!r.ok) throw new Error(r.why);
  return r.answer;
};

test("an existing clone is answered, whether its origin is https or ssh, in any case", async () => {
  const ws = workspace();
  mkdirSync(join(ws, "unrelated"));
  clone(join(ws, "widgets"), "git@github.com:ACME/widgets.git");
  const a = await answer([ws]);
  expect(a.folder).toBe(join(ws, "widgets"));
  expect(a.clone).toBe("existing");
  expect(a.others).toEqual([]);
  expect(a.base).toBe("main");
  expect(a.name).toBe("Widgets");

  const ws2 = workspace();
  clone(join(ws2, "w"), "https://github.com/acme/WIDGETS.git");
  expect((await answer([ws2])).folder).toBe(join(ws2, "w"));
  const ws3 = workspace();
  clone(join(ws3, "w"), "ssh://git@github.com/acme/widgets");
  expect((await answer([ws3])).folder).toBe(join(ws3, "w"));
  // Another repository's clone is not it.
  const ws4 = workspace();
  clone(join(ws4, "widgets"), "https://github.com/acme/gadgets");
  expect((await answer([ws4])).clone).toBe("will_clone");
});

test("no clone: a folder is proposed under the first workspace folder, not created", async () => {
  const first = workspace();
  const second = workspace();
  const a = await answer([first, second]);
  expect(a.folder).toBe(join(first, "Widgets"));
  expect(a.clone).toBe("will_clone");
  expect(existsSync(join(first, "Widgets"))).toBe(false);
  expect(a.base).toBe("main");
});

test("several matches: the main clone named like the repository, the others listed", async () => {
  const ws = workspace();
  clone(join(ws, "widgets-copy"), "https://github.com/acme/widgets");
  clone(join(ws, "widgets"), "https://github.com/acme/widgets");
  git(join(ws, "widgets"), "worktree", "add", "-q", "-b", "fix", join(ws, "widgets-fix-616"));
  const a = await answer([ws]);
  expect(a.folder).toBe(join(ws, "widgets"));
  expect(a.clone).toBe("existing");
  expect([...(a.others ?? [])].sort()).toEqual([
    join(ws, "widgets-copy"),
    join(ws, "widgets-fix-616"),
  ]);
});

test("several matches and no main clone: none proposed, the matches listed", async () => {
  const ws = workspace();
  clone(join(ws, "a"), "https://github.com/acme/widgets");
  clone(join(ws, "b"), "https://github.com/acme/widgets");
  const a = await answer([ws]);
  expect(a.folder).toBeNull();
  expect(a.clone).toBeNull();
  expect(a.others).toEqual([join(ws, "a"), join(ws, "b")]);
  // A lone worktree is no main clone either.
  const ws2 = workspace();
  clone(join(ws2, "base"), "https://github.com/acme/widgets");
  git(join(ws2, "base"), "worktree", "add", "-q", "-b", "x", join(ws2, "widgets"));
  const b = await answer([ws2]);
  expect(b.folder).toBeNull();
  expect(b.others).toEqual([join(ws2, "base"), join(ws2, "widgets")]);
});

test("the landing mode follows the base branch's rules", async () => {
  const ws = workspace();
  gh.setRules("main", null);
  const none = await answer([ws]);
  expect(none.landing?.mode).toBe("direct");
  expect(none.landing?.reason).toContain("no rules");
  gh.setRules("main", { contexts: ["build", "test"], requirePullRequest: true });
  const checks = await answer([ws]);
  expect(checks.landing?.mode).toBe("pr_green");
  expect(checks.landing?.reason).toContain("build, test");
  gh.setRules("main", { contexts: [], requirePullRequest: true });
  expect((await answer([ws])).landing?.mode).toBe("pr_person");
  gh.setRules("main", null);
  gh.setRuleset("main", { contexts: ["ci"], requirePullRequest: false });
  expect((await answer([ws])).landing?.mode).toBe("pr_green");
  gh.setRuleset("main", null);
});

test("a machine without a GitHub login says so", async () => {
  const bin = join(root, "nologin");
  mkdirSync(bin);
  const r = await intake(
    link,
    answering,
    undefined,
    options([workspace()], { gh: fakeGh(bin, undefined) }),
  );
  expect(r.ok).toBe(false);
  expect(!r.ok && r.why).toContain("no GitHub login");
});

test("a local path or a plain address answers as before, with no GitHub fields", async () => {
  const r = await intake(
    pathToFileURL(gh.remote).href,
    answering,
    undefined,
    options([workspace()]),
  );
  if (!r.ok) throw new Error(r.why);
  expect(r.answer).toEqual({ name: "Widgets", description: "Widgets.", base: "main", note: null });
});

test("the workspace folders setting: read and changed from the CLI", async () => {
  const config = mkdtempSync(join(root, "cfg-"));
  const out: string[] = [];
  const env: Env = {
    configDir: config,
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    write: () => {},
    var: () => undefined,
    openUrl: () => false,
    sleep: async () => {},
    hostname: "box",
    prompt: () => undefined,
    now: () => Date.now(),
  };
  expect(await hmu(["worker", "workspace"], env)).toBe(0);
  expect(out.join("")).toBe("~/Documents/workspace\n");
  out.length = 0;
  expect(await hmu(["worker", "workspace", "set", "/srv/a", "~/b", "/srv/a"], env)).toBe(0);
  expect(out.join("")).toBe("/srv/a\n~/b\n");
  out.length = 0;
  expect(await hmu(["worker", "workspace"], env)).toBe(0);
  expect(out.join("")).toBe("/srv/a\n~/b\n");
  out.length = 0;
  expect(await hmu(["worker", "workspace", "set", "relative"], env)).not.toBe(0);
});
