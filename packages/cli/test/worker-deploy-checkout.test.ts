/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The fresh checkout of a commit for a deploy step: it holds the requested
// commit (not the clone's tip), and it is gone afterwards, also when the
// command that used it failed or the commit is not there.

import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git } from "../src/runner-git.ts";
import { withCheckout } from "../src/worker-deploy-checkout.ts";
import { runDeployStep } from "../src/worker-deploy-exec.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-deploy-checkout-"));
const git = () => new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });
const plain = async (dir: string, list: string[]) =>
  Git.said(await git().run(dir, undefined, list), list);

/** A shared clone (its git directory) with two commits: `one` has a.txt "one", `two` (the tip) has "two". */
async function clone(dir: string): Promise<{ mirror: string; one: string; two: string }> {
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "a.txt"), "one\n");
  await plain(seed, ["add", "--all"]);
  await plain(seed, ["commit", "--quiet", "-m", "first"]);
  const one = await plain(seed, ["rev-parse", "HEAD"]);
  writeFileSync(join(seed, "a.txt"), "two\n");
  await plain(seed, ["commit", "--quiet", "-a", "-m", "second"]);
  const two = await plain(seed, ["rev-parse", "HEAD"]);
  const folder = join(dir, "folder");
  await plain(dir, ["clone", "--quiet", "--", seed, folder]);
  return { mirror: join(folder, ".git"), one, two };
}

test("the checkout holds the requested commit and is removed after use", async () => {
  const d = tmp();
  const { mirror, one, two } = await clone(d);
  const root = join(d, "checkouts");
  mkdirSync(root);
  let seen = "";
  const result = await withCheckout(
    git(),
    mirror,
    one,
    async (dir) => {
      seen = dir;
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\n");
      expect(await git().plain(dir, ["rev-parse", "HEAD"])).toBe(one);
      expect(one).not.toBe(two);
      return "value of the step";
    },
    root,
  );
  expect(result).toBe("value of the step");
  expect(seen.startsWith(root)).toBe(true);
  expect(existsSync(seen)).toBe(false);
  expect(readdirSync(root)).toEqual([]);
  // The shared clone is as it was: still the tip, nothing written into it by the checkout.
  expect(await plain(d, ["--git-dir", mirror, "rev-parse", "HEAD"])).toBe(two);
});

test("a name of the commit is resolved in the clone; the checkout is of that commit", async () => {
  const d = tmp();
  const { mirror, one } = await clone(d);
  const root = join(d, "checkouts");
  mkdirSync(root);
  const head = await withCheckout(
    git(),
    mirror,
    `${one.slice(0, 12)}`,
    (dir) => git().plain(dir, ["rev-parse", "HEAD"]),
    root,
  );
  expect(head).toBe(one);
  expect(readdirSync(root)).toEqual([]);
});

test("the checkout is removed when the command that used it fails, and when the step throws", async () => {
  const d = tmp();
  const { mirror, one } = await clone(d);
  const root = join(d, "checkouts");
  mkdirSync(root);
  const script = join(d, "fail.js");
  writeFileSync(script, `console.error("failing in " + process.cwd()); process.exit(7);`);
  let seen = "";
  const failed = await withCheckout(
    git(),
    mirror,
    one,
    async (dir) => {
      seen = dir;
      expect(existsSync(join(dir, "a.txt"))).toBe(true);
      return runDeployStep(
        [process.execPath, script],
        { commit: one, repo: "web", project: "shop" },
        { cwd: dir },
      );
    },
    root,
  );
  expect(failed.outcome).toBe("failed");
  expect(failed.exit).toBe(7);
  expect(existsSync(seen)).toBe(false);
  expect(readdirSync(root)).toEqual([]);

  await expect(
    withCheckout(
      git(),
      mirror,
      one,
      async (dir) => {
        seen = dir;
        throw new Error("the step threw");
      },
      root,
    ),
  ).rejects.toThrow("the step threw");
  expect(existsSync(seen)).toBe(false);
  expect(readdirSync(root)).toEqual([]);
});

test("a commit the clone does not hold makes no checkout and leaves nothing", async () => {
  const d = tmp();
  const { mirror } = await clone(d);
  const root = join(d, "checkouts");
  mkdirSync(root);
  let ran = false;
  await expect(
    withCheckout(
      git(),
      mirror,
      "0123456789abcdef0123456789abcdef01234567",
      async () => {
        ran = true;
      },
      root,
    ),
  ).rejects.toThrow();
  expect(ran).toBe(false);
  expect(readdirSync(root)).toEqual([]);
});
