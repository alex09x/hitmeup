/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Runner's git (the Rust tests of runner_git.rs), with a real local bare
// repository as the remote; and the Runner's state, deadline, prompt, report
// and program runs.

import { describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { review } from "@hitmeup/proto";
import { Done, exec } from "../src/runner-exec.ts";
import { Git } from "../src/runner-git.ts";
import { forCandidate, reviewedMessage, verifyAuthors } from "../src/runner-git-author.ts";
import { changedPaths, mergeByPath, modifyDelete, reviewChanges } from "../src/runner-git-merge.ts";
import { handoffPrompt } from "../src/runner-prompt.ts";
import { openDir, readReport } from "../src/runner-report.ts";
import * as kept from "../src/runner-state.ts";
import { Watch } from "../src/runner-watch.ts";
import { within } from "../src/worker-scope.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-runner-"));
const git = () => new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });

/** Plain git in `dir` (the seed repository of a test). */
const plain = async (dir: string, list: string[]) =>
  Git.said(await git().run(dir, undefined, list), list);

/** A bare repository `origin.git` in `dir` with one commit on `main` (README.md), made from `dir/seed`. */
async function origin(dir: string): Promise<string> {
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await plain(seed, ["add", "--all"]);
  await plain(seed, ["commit", "--quiet", "-m", "first"]);
  const to = join(dir, "origin.git");
  await plain(dir, ["clone", "--quiet", "--bare", "--", seed, to]);
  return to;
}

/** The project's folder, a clone of `url` in `dir`: its git directory is the store. */
async function store(dir: string, url: string, name = "folder"): Promise<string> {
  const folder = join(dir, name);
  await plain(dir, ["clone", "--quiet", "--", url, folder]);
  return join(folder, ".git");
}

const tree = (dir: string, name: string) => ({
  dir: join(dir, "work", name),
  index: join(dir, "idx", name),
});

describe("the reviewed message with an issue line", () => {
  test("keeps the body and adds 'Fixes #N' once", async () => {
    const d = tmp();
    const seed = join(d, "seed");
    mkdirSync(seed, { recursive: true });
    await plain(seed, ["init", "--quiet", "-b", "main"]);
    writeFileSync(join(seed, "a"), "a\n");
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", "-m", "Title\n\nMore text.\n\nTicket: site#1"]);
    const g = git();
    const m = join(seed, ".git");
    const body = "Title\n\nMore text.\n\nTicket: site#1";
    expect(await reviewedMessage(g, m, "HEAD", "site#1", 8)).toBe(`${body}\nFixes #8`);
    expect(await reviewedMessage(g, m, "HEAD", "site#1", 8, false)).toBe(`${body}\nRefs #8`);
    writeFileSync(join(seed, "a"), "b\n");
    await plain(seed, ["commit", "--quiet", "-a", "-m", `${body}\nFixes #8`]);
    expect(await reviewedMessage(g, m, "HEAD", "site#1", 8)).toBe(`${body}\nFixes #8`);
    expect(await reviewedMessage(g, m, "HEAD", "site#1")).toBeUndefined();
  });
});

describe("the Runner's git", () => {
  test("managed git disables HTTP redirects", async () => {
    const d = tmp();
    const v = await within({ agentId: "A", policy: join(d, "p"), state: d }, () =>
      plain(d, ["config", "--get", "http.followRedirects"]),
    );
    expect(v).toBe("false");
  });

  test("a matching tip does not hide an unattributed parent or an agent trailer", async () => {
    const d = tmp();
    const url = await origin(d);
    const g = git();
    const m = await store(d, url);
    const base = await g.base(m, url, "main");
    const t = await g.ok(m, ["rev-parse", `${base}^{tree}`]);
    const other = forCandidate(g.pass, { name: "Other", email: "other@example.org" });
    const foreign = await other.ok(m, ["commit-tree", t, "-p", base, "-m", "Earlier change"]);
    const head = await g.ok(m, ["commit-tree", t, "-p", foreign, "-m", "Implement site#1"]);
    expect(verifyAuthors(g, m, base, head)).rejects.toThrow(foreign);
    const trailer = await g.ok(m, [
      "commit-tree",
      t,
      "-p",
      base,
      "-m",
      "Change",
      "-m",
      "Co-Authored-By: Tool <tool@example.org>",
    ]);
    expect(verifyAuthors(g, m, base, trailer)).rejects.toThrow("co-author");
  });

  test("a check gets both sides of a rename with lossless path separators", async () => {
    const d = tmp();
    const repo = await origin(d);
    const seed = join(d, "seed");
    const g = git();
    const m = await store(d, repo);
    const base = await g.base(m, repo, "main");
    renameSync(join(seed, "README.md"), join(seed, "new file\nwith newline.md"));
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", "-m", "Rename"]);
    await plain(seed, ["push", repo, "main"]);
    const head = await g.base(m, repo, "main");
    const raw = join(d, "paths");
    await changedPaths(g, m, base, head, raw);
    expect(readFileSync(raw, "utf8")).toBe("README.md\0new file\nwith newline.md\0");
  });

  // The patch is a file the reviewer reads, so its bound is not the 12 KiB of
  // the evidence in a verdict: a snapshot has no Git history to make it from.
  test("a reviewer gets the patch of an ordinary change, and none past the bound", async () => {
    const d = tmp();
    const repo = await origin(d);
    const seed = join(d, "seed");
    const g = git();
    const m = await store(d, repo);
    const base = await g.base(m, repo, "main");
    writeFileSync(join(seed, "page.txt"), "one line of the page\n".repeat(2000));
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", "-m", "A page"]);
    await plain(seed, ["push", repo, "main"]);
    const head = await g.base(m, repo, "main");
    const scope = join(d, "scope");
    mkdirSync(scope);
    const listed = '{"status":"A","path":"page.txt"}\n';
    const ev = await reviewChanges(g, m, base, head, scope);
    expect(readFileSync(ev.paths, "utf8")).toBe(listed);
    const patch = readFileSync(ev.patch as string, "utf8");
    expect(patch.length).toBeGreaterThan(review.CONFLICT_EVIDENCE_BYTES);
    expect(patch).toContain("diff --git a/page.txt b/page.txt");
    expect(patch.split("\n").filter((l) => l === "+one line of the page")).toHaveLength(2000);
    // Past the bound there is no patch file; the list of paths is still complete.
    const none = await reviewChanges(g, m, base, head, scope, 1024);
    expect(none.patch).toBeUndefined();
    expect(existsSync(join(scope, "candidate.diff"))).toBe(false);
    expect(readFileSync(none.paths, "utf8")).toBe(listed);
  });

  test("a run works in a folder of its own and its result goes to the store's own ref once", async () => {
    const d = tmp();
    const url = await origin(d);
    const g = git();
    const m = await store(d, url);
    const base = await g.base(m, url, "main");
    expect(base.length).toBe(40);
    const t = tree(d, "r1");
    await g.export(m, t, base);
    await g.scratch(t.dir);
    expect(existsSync(join(t.dir, "README.md"))).toBe(true);
    // A repository of its own, not a worktree of the store: it only reads the store's objects.
    expect(statSync(join(t.dir, ".git")).isDirectory()).toBe(true);
    expect(readFileSync(join(t.dir, ".git/objects/info/alternates"), "utf8")).toBe(
      `${join(m, "objects")}\n`,
    );
    expect(await g.plain(t.dir, ["rev-parse", "HEAD"])).toBe(base);
    expect(await g.plain(t.dir, ["status", "--porcelain"])).toBe("");
    expect(await g.snapshot(m, t, base, "nothing")).toBeUndefined();
    // A hook and a file monitor set up in the shared clone never run on the Runner's side.
    const mark = join(d, "ran");
    mkdirSync(join(m, "hooks"), { recursive: true });
    writeFileSync(join(m, "hooks/pre-commit"), `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
    writeFileSync(
      join(m, "config"),
      `${readFileSync(join(m, "config"), "utf8")}[core]\n\tfsmonitor = touch ${mark}\n`,
    );
    writeFileSync(join(t.dir, "index.html"), "<h1>web</h1>\n");
    const head = (await g.snapshot(m, t, base, "site#1: the page")) as string;
    expect(existsSync(mark)).toBe(false);
    expect(await g.ok(m, ["ls-tree", "-r", "--name-only", head])).toBe("README.md\nindex.html");
    // The result is a ref of the store; the remote never gets it.
    const ref = "refs/heads/hmu/site-1/r1";
    expect(await g.remote(m, m, ref)).toBeUndefined();
    await g.keep(m, "R1", head);
    expect(await g.push(m, m, head, ref)).toBeUndefined();
    expect(await g.remote(m, m, ref)).toBe(head);
    expect(await g.remote(m, url, ref)).toBeUndefined();
    // A ref that is there is never moved.
    writeFileSync(join(t.dir, "more.txt"), "more\n");
    const next = (await g.snapshot(m, t, head, "more")) as string;
    expect(await g.push(m, m, next, ref)).toBeDefined();
    expect(await g.remote(m, m, ref)).toBe(head);
    expect(await g.remote(m, url, "refs/heads/main")).toBe(base);
    await g.drop(m, "R1");
  });

  test("a base that moved is merged and a conflict is said", async () => {
    const d = tmp();
    const url = await origin(d);
    const g = git();
    const m = await store(d, url);
    const base = await g.base(m, url, "main");
    const [clean, clash] = [tree(d, "w1"), tree(d, "w2")];
    await g.export(m, clean, base);
    await g.export(m, clash, base);
    writeFileSync(join(clean.dir, "index.html"), "page\n");
    const page = (await g.snapshot(m, clean, base, "page")) as string;
    writeFileSync(join(clash.dir, "README.md"), "# mine\n");
    const mine = (await g.snapshot(m, clash, base, "mine")) as string;
    expect(await g.merged(m, [base, page], join(d, "merge"))).toBe(page);
    const seed = join(d, "seed");
    writeFileSync(join(seed, "README.md"), "# theirs\n");
    await plain(seed, ["commit", "--quiet", "-am", "theirs"]);
    await plain(seed, ["push", "--quiet", "--", url, "main:main"]);
    const moved = await g.base(m, url, "main");
    expect(moved).not.toBe(base);
    const both = (await g.merged(m, [moved, page], join(d, "merge"))) as string;
    expect(both).not.toBe(page);
    expect(await g.ok(m, ["show", `${both}:README.md`])).toBe("# theirs");
    await g.ok(m, ["show", `${both}:index.html`]);
    expect(await g.merged(m, [moved, mine], join(d, "merge"))).toBeUndefined();
    const check = tree(d, "check");
    await g.export(m, check, both);
    expect(readFileSync(join(check.dir, "README.md"), "utf8")).toBe("# theirs\n");
    expect(existsSync(join(check.dir, "index.html")) && existsSync(join(check.dir, ".git"))).toBe(
      true,
    );
    // The fallback sees modify/delete as a conflict.
    rmSync(join(seed, "README.md"));
    await plain(seed, ["commit", "--quiet", "-am", "remove"]);
    await plain(seed, ["push", "--quiet", "--", url, "main:main"]);
    const removed = await g.base(m, url, "main");
    expect(await mergeByPath(g, m, removed, mine, join(d, "legacy"))).toBeUndefined();
  });

  test("an address is never read as an option", async () => {
    const d = tmp();
    const g = git();
    const m = join(d, "store.git");
    await plain(d, ["init", "--bare", "--quiet", "--", m]);
    const mark = join(d, "ran");
    expect(g.base(m, `--upload-pack=touch ${mark}`, "main")).rejects.toThrow();
    expect(existsSync(mark)).toBe(false);
  });

  test("an unmerged listing names modify/delete", () => {
    const e = (stage: number, path: string) => `100644 ${"a".repeat(40)} ${stage}\t${path}\0`;
    expect(modifyDelete(Buffer.from(e(1, "a") + e(2, "a")))).toBe(true);
    expect(modifyDelete(Buffer.from(e(1, "a") + e(2, "a") + e(3, "a")))).toBe(false);
    expect(
      modifyDelete(Buffer.from(e(1, "a") + e(3, "a") + e(1, "b") + e(2, "b") + e(3, "b"))),
    ).toBe(true);
    expect(() => modifyDelete(Buffer.from("bad\0"))).toThrow();
  });
});

describe("the Runner's records", () => {
  test("a claim key is kept until a Run was kept for it", () => {
    const s = tmp();
    const make = (key: string) => ({ key, allowed: [] });
    const first = kept.asking(s, make);
    expect(kept.asking(s, make)).toEqual(first);
    kept.nextClaim(s);
    expect(kept.asking(s, make).key).not.toBe(first.key);
    // A pre-v59 file kept just the key; anything else is damaged.
    writeFileSync(join(s, "claim.json"), JSON.stringify({ key: "old" }));
    expect(kept.asking(s, make).key).toBe("old");
    writeFileSync(join(s, "claim.json"), JSON.stringify({ key: "old", x: 1 }));
    expect(() => kept.asking(s, make)).toThrow("damaged");
  });

  test("runs are kept by id, one Runner per state", () => {
    const s = tmp();
    const k: kept.Kept = {
      handoff: { run: { id: "R1", fence: 3 }, ticket: { name: "w#1" } },
      end_key: "k",
      end: null,
      push_refusals: 0,
      last_push_refusal: null,
    };
    kept.keep(s, k);
    expect(kept.all(s).map(kept.keptId)).toEqual(["R1"]);
    expect([kept.keptFence(k), kept.keptName(k)]).toEqual([3, "w#1"]);
    kept.forget(s, "R1");
    expect(kept.all(s)).toEqual([]);
    using _ = kept.lockState(s);
    expect(() => kept.lockState(s)).toThrow("another Runner");
  });

  test("the deadline is counted from the ask, less a margin", () => {
    const w = new Watch(1000, 60_000);
    expect(w.deadline).toBe(1000 + 54_000);
    expect(w.every).toBe(20_000);
    w.confirmed(5000);
    expect(w.deadline).toBe(59_000);
    expect(new Watch(0, 3000).deadline).toBe(1500);
  });

  test("the hand-off says the Ticket as data and the rules last", () => {
    const h = {
      ticket: {
        name: "web#2",
        title: "The page",
        text: "make it",
        criteria: [{ id: "c1", text: "it shows" }],
        fix_round: 2,
        note: "redo",
      },
      request: { code: "web", title: "Site", spec: " the spec " },
      run: { purpose: "fix" },
      profile: { checks: [["bun", "test", "a b"]] },
    };
    const p = handoffPrompt("shop/builder", h, "/r/report.md");
    expect(p).toContain("# Ticket web#2: The page\n<<<\nmake it\n>>>");
    expect(p).toContain("- c1: it shows");
    expect(p).toContain("round 2). No earlier result was kept");
    expect(p).toContain("(web: Site)\n<<<\nthe spec\n>>>");
    expect(p).toContain("- bun test 'a b'");
    expect(p.trimEnd()).toEndWith("the files and the checks are the result.");
  });

  test("only a bounded regular report in the original folder is read", () => {
    const d = tmp();
    const original = join(d, "run");
    mkdirSync(original);
    const dir = openDir(original);
    const outside = join(d, "outside");
    writeFileSync(outside, "Outside");
    const report = join(original, "report.md");
    symlinkSync(outside, report);
    expect(() => readReport(dir)).toThrow();
    unlinkSync(report);
    linkSync(outside, report);
    expect(() => readReport(dir)).toThrow();
    unlinkSync(report);
    writeFileSync(report, "x".repeat(64 * 1024 + 1));
    expect(() => readReport(dir)).toThrow();
    writeFileSync(report, "A report");
    expect(readReport(dir)).toBe("A report");
  });

  test("a program runs in a cleared environment with what is named", async () => {
    process.env.HMU_SECRET_INPUT = "x";
    const d = await exec({
      argv: ["/bin/sh", "-c", "echo ${A}-${HMU_SECRET_INPUT}-${HOME}"],
      cwd: tmpdir(),
      set: [["A", "1"]],
      timeoutMs: 5000,
      maxOutput: 1000,
    });
    expect(d.ok() && d.out.trim()).toBe("1--");
    const loud = await exec({
      argv: ["/bin/sh", "-c", "yes"],
      cwd: tmpdir(),
      timeoutMs: 5000,
      maxOutput: 100,
    });
    expect(loud.stopped).toBe("/bin/sh wrote more than 100 bytes and was stopped");
    const failed = await exec({
      argv: ["/bin/sh", "-c", "echo no >&2; exit 4"],
      cwd: tmpdir(),
      timeoutMs: 5000,
      maxOutput: 100,
    });
    expect(failed.why("the check")).toBe("the check ended with status 4: no");
  });

  test("a Done without a leading text words its reason as before", () => {
    const plain = new Done(4, "", "no\n", undefined, 0);
    expect(plain.why("the check")).toBe("the check ended with status 4: no");
    expect(plain.tail(2)).toBe("no");
    expect(new Done(undefined, "", "", undefined, 0).why("x")).toBe("x was ended by a signal");
  });

  test("a leading text comes first and whole, then the end of stderr, never its start", () => {
    const err = `START-OF-ERR\n${"debug line\n".repeat(500)}END-OF-ERR`;
    const lead = "the ACP session failed: boom (code -32603) data: {}";
    const why = new Done(1, "", err, undefined, 0, lead).why("the agent");
    expect(why.startsWith(`${lead}\n`)).toBe(true);
    expect(why.endsWith("END-OF-ERR")).toBe(true);
    expect(why).not.toContain("START-OF-ERR");
    expect(why.length).toBeLessThan(lead.length + 400);
    expect(new Done(1, "", "", undefined, 0, lead).why("the agent")).toBe(lead);
  });

  test("a leading text over the cap is cut with a marker", () => {
    const why = new Done(1, "", "tail", undefined, 0, "x".repeat(5000)).why("the agent");
    expect(why.startsWith("x".repeat(2000))).toBe(true);
    expect(why).not.toContain("x".repeat(2001));
    expect(why).toContain("[cut]");
    expect(why.endsWith("tail")).toBe(true);
  });
});
