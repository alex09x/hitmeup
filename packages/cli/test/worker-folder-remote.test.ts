/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project bound to a remote address that is not GitHub gets a folder too
// (no Rust counterpart): the machine clones it under the first workspace
// folder, as for a GitHub link, and the folder is the project's repository.
// A local path or a file:// URL is its own repository and has no folder. A
// bare repository stands in for the remote; git's `insteadOf` sends the
// address to it.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BindingRefused, bindFolder, linkOf } from "../src/worker-folder.ts";
import { saveWorkspaces } from "../src/worker-workspaces.ts";
import { git } from "./runner-support.ts";

const REMOTE = "ssh://git@git.example.test/acme/web.git";
let root = "";
let config = "";
let workspace = "";
let bare = "";
let saved: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hmu-remote-folder-"));
  config = join(root, "config");
  mkdirSync(config);
  workspace = join(root, "workspace");
  saveWorkspaces(config, [workspace]);
  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, ["init", "--quiet"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  git(seed, ["add", "--all"]);
  git(seed, ["commit", "--quiet", "-m", "first"]);
  bare = join(root, "remote.git");
  git(root, ["clone", "--quiet", "--bare", "--", seed, bare]);
  const gitconfig = join(root, "gitconfig");
  writeFileSync(gitconfig, `[url "file://${bare}"]\n\tinsteadOf = ${REMOTE}\n`);
  saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
});
afterEach(() => {
  if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = saved;
  rmSync(root, { recursive: true, force: true });
});

test("a remote address gets a folder named for the repository under the first workspace folder", () => {
  expect(linkOf({ url: REMOTE, name: "web" }, config)).toEqual({ folder: join(workspace, "web") });
  // The owner's folder, when one was given.
  const mine = join(root, "mine");
  expect(linkOf({ url: REMOTE, name: "web", folder: mine }, config)).toEqual({ folder: mine });
  // A path, a file:// URL, and a binding with no configuration to read have none.
  expect(linkOf({ url: bare, name: "web" }, config)).toEqual({});
  expect(linkOf({ url: `file://${bare}`, name: "web" }, config)).toEqual({});
  expect(linkOf({ url: REMOTE, name: "web" })).toEqual({});
  // A name that is no folder name is refused, not made one.
  expect(() => linkOf({ url: REMOTE, name: "../x" }, config)).toThrow(BindingRefused);
});

test("the machine clones the remote into that folder, and an existing clone of it is left alone", async () => {
  const repo = { url: REMOTE, name: "web" };
  await bindFolder(repo, undefined, config);
  const folder = join(workspace, "web");
  expect(readFileSync(join(folder, "README.md"), "utf8")).toBe("# web\n");
  // A clone that is there is only checked.
  writeFileSync(join(folder, "mine.txt"), "uncommitted\n");
  await bindFolder(repo, undefined, config);
  expect(readFileSync(join(folder, "mine.txt"), "utf8")).toBe("uncommitted\n");
});

test("a folder that is a clone of another address is refused, and nothing local is cloned", async () => {
  const folder = join(workspace, "web");
  mkdirSync(workspace);
  git(workspace, ["clone", "--quiet", "--", bare, folder]);
  git(folder, ["remote", "set-url", "origin", "ssh://git@git.example.test/acme/other.git"]);
  await expect(bindFolder({ url: REMOTE, name: "web" }, undefined, config)).rejects.toThrow(
    "has the origin ssh://git.example.test/acme/other.git",
  );
  // A local path is its own store: nothing is cloned for it.
  rmSync(workspace, { recursive: true, force: true });
  await bindFolder({ url: bare, name: "web" }, undefined, config);
  expect(existsSync(workspace)).toBe(false);
});
