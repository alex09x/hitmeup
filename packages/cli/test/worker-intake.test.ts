/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A new project's intake on the machine (src/worker-intake.ts), on a
// temporary Git repository (no network): a path and a file:// URL are
// cloned into a folder of their own, the owner's folder is never written,
// the base branch comes from the repository, and the agent's answer fills the
// name and description (or the form says it was not made). No Git author.

import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Client, ClientError } from "@hitmeup/client";
import { startedWith } from "../src/route.ts";
import { intake, parseAnswer, type Run, serveIntakes } from "../src/worker-intake.ts";
import { nameOfSource, scrub } from "../src/worker-intake-git.ts";

const root = mkdtempSync(join(tmpdir(), "hmu-intake-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// The machine's own git config is not this test's: an empty one of its own.
process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
writeFileSync(process.env.GIT_CONFIG_GLOBAL, "");
process.env.GIT_CONFIG_NOSYSTEM = "1";

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

const repo = join(root, "shop");
spawnSync("mkdir", [repo]);
git(repo, "init", "--quiet", "--initial-branch", "trunk");
git(repo, "config", "user.name", "Alex Owner");
git(repo, "config", "user.email", "alex@example.org");
writeFileSync(join(repo, "README.md"), "# Shop\nA small web shop.\n");
git(repo, "add", "README.md");
git(repo, "commit", "--quiet", "-m", "first");

/** The repository's files and their times, to see that nothing of it is written. */
const snapshot = (dir: string) =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => !f.startsWith(".git/index") && !f.startsWith(".git/logs"))
    .sort()
    .map((f) => `${f}:${statSync(join(dir, f)).mtimeMs}`);

const answering =
  (text: string, seen?: string[]): Run =>
  async (_prompt, cwd) => {
    seen?.push(cwd);
    return { text };
  };

test("a path: cloned apart, never written; its branch; the agent names it; no author", async () => {
  const before = snapshot(repo);
  const seen: string[] = [];
  const r = await intake(
    repo,
    answering('Sure. {"name": "Shop", "description": "A small web shop for testing."}', seen),
  );
  expect(r).toEqual({
    ok: true,
    answer: {
      name: "Shop",
      description: "A small web shop for testing.",
      base: "trunk",
      note: null,
    },
  });
  // The agent read a clone, not the owner's folder, and the clone is gone.
  expect(seen[0]).not.toBe(repo);
  expect(seen[0]?.startsWith(tmpdir())).toBe(true);
  expect(statSync(seen[0] as string, { throwIfNoEntry: false })).toBeUndefined();
  expect(snapshot(repo)).toEqual(before);
});

test("a file:// URL: the clone's branch", async () => {
  const r = await intake(
    pathToFileURL(repo).href,
    answering('{"name":"Shop","description":"A shop."}'),
  );
  if (!r.ok) throw new Error(r.why);
  expect(r.answer.base).toBe("trunk");
});

test("the agent fails or answers badly: the name from the address, and the form says why", async () => {
  const failed: Run = async () => ({ text: "", failed: "the chooser named no agent for chat" });
  const r = await intake(repo, failed);
  if (!r.ok) throw new Error(r.why);
  expect(r.answer.name).toBe("shop");
  expect(r.answer.description).toBe("");
  expect(r.answer.note).toBe("The description was not made: the chooser named no agent for chat.");
  const bad = await intake(repo, answering("no json here"));
  expect(bad.ok && bad.answer.note).toBe(
    "The description was not made: the agent answered no JSON object.",
  );
});

test("what cannot be read is said", async () => {
  const plain = join(root, "plain");
  spawnSync("mkdir", [plain]);
  const run = answering("{}");
  expect(await intake("relative/path", run)).toEqual({
    ok: false,
    why: "Enter the repository's full path on the machine, or its URL.",
  });
  expect(await intake(join(root, "none"), run)).toEqual({
    ok: false,
    why: `There is no folder ${join(root, "none")} on the machine.`,
  });
  expect(await intake(plain, run)).toEqual({ ok: false, why: `${plain} is not a Git repository.` });
  const missing = await intake(pathToFileURL(join(root, "none.git")).href, run);
  expect(missing.ok).toBe(false);
});

test("lengths are characters, as the projects count them", () => {
  const emoji = "🙂".repeat(64);
  expect(parseAnswer(`{"name":"${emoji}","description":"x"}`)).toEqual({
    name: emoji,
    description: "x",
  });
  expect(typeof parseAnswer(`{"name":"${emoji}🙂","description":"x"}`)).toBe("string");
});

test("the worker stopping ends a clone at once", async () => {
  const stop = new AbortController();
  stop.abort();
  const r = await intake(pathToFileURL(repo).href, answering("{}"), stop.signal);
  expect(r).toEqual({ ok: false, why: "The repository could not be cloned: the worker stopped" });
});

test("a take whose replies were both lost is asked again under its key on the next pass", async () => {
  const keys: string[] = [];
  let lost = 2;
  let queued = true;
  const c = {
    call: async (method: string, path: string, o: { body?: { key?: string } } = {}) => {
      if (path === "/v1/worker/intakes/take") {
        keys.push(o.body?.key ?? "");
        if (lost > 0) {
          lost -= 1;
          throw ClientError.transport("reset");
        }
        if (!queued) return undefined;
        queued = false;
        // (A relative path fails at once: no agent, no network.)
        return { id: "i1", claim: "c1", source: "relative" };
      }
      return { method };
    },
  } as unknown as Client;
  // Both replies lost: the pass ends with the server not reached.
  await expect(serveIntakes(c, root, () => undefined)).rejects.toThrow();
  // The next pass asks under the same key, and gets its take.
  expect(await serveIntakes(c, root, () => undefined)).toBe(1);
  expect(keys[1]).toBe(keys[0] as string);
  expect(keys[2]).toBe(keys[0] as string);
  // Answered: the next take has a key of its own.
  expect(keys.at(-1)).not.toBe(keys[0]);
});

test("the log says the agent, model and effort chosen, as the Runs do", () => {
  expect(
    startedWith({ tool: "codex", model: "gpt-5", effort: "high", source: "jev", confidence: 0.8 }),
  ).toBe("started with codex gpt-5 effort high (chosen by Jev, confidence 0.80)");
  expect(startedWith({ tool: "claude", model: "sonnet", source: "default" })).toBe(
    "started with claude sonnet (the first suitable agent's fallback model)",
  );
});

test("the agent's answer and the address's name", () => {
  expect(parseAnswer('{"name":"  A  b ","description":" One.\\n Two. "}')).toEqual({
    name: "A b",
    description: "One. Two.",
  });
  expect(typeof parseAnswer('{"name":"","description":"x"}')).toBe("string");
  expect(typeof parseAnswer(`{"name":"${"n".repeat(65)}","description":"x"}`)).toBe("string");
  expect(typeof parseAnswer('{"name":"x"}')).toBe("string");
  expect(nameOfSource("https://github.com/acme/web-shop.git")).toBe("web-shop");
  expect(nameOfSource("git@github.com:acme/web-shop.git")).toBe("web-shop");
  expect(nameOfSource("/srv/code/shop/")).toBe("shop");
  // A path ending in `.git` itself: the folder above.
  expect(nameOfSource("/srv/code/shop/.git")).toBe("shop");
  // No sign-in of an address in what git says.
  expect(scrub("fatal: unable to access 'https://bob:s3cret@host/x.git/'")).toBe(
    "fatal: unable to access 'https://host/x.git/'",
  );
  // Never a query or a fragment (they may carry a secret).
  expect(nameOfSource("https://github.com/acme/web-shop.git?token=SECRET#x")).toBe("web-shop");
});

test("a bare repository, and a folder inside a work tree (cloned from its top)", async () => {
  const bare = join(root, "shop-bare.git");
  git(root, "clone", "--quiet", "--bare", repo, bare);
  const fromBare = await intake(bare, answering('{"name":"Shop","description":"A shop."}'));
  expect(fromBare.ok).toBe(true);
  const inner = join(repo, "sub");
  spawnSync("mkdir", [inner]);
  const fromInner = await intake(inner, answering('{"name":"Shop","description":"A shop."}'));
  expect(fromInner.ok && fromInner.answer.base).toBe("trunk");
  rmSync(inner, { recursive: true, force: true });
});
