/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue deletes the Run branches of a closed Request (no Rust
// counterpart), with a real repository, its working folder and a bare remote:
// both copies go; the head of an open PR stays; a branch a landing Ticket
// holds stays until a later pass finds it released; a deletion that fails is
// tried again in the next pass; a server without the route is skipped.

import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@hitmeup/client";
import type { runClean } from "@hitmeup/proto";
import { type Pruning, pruneClosed } from "../src/queue-prune.ts";
import type { RunnerConfig } from "../src/runner-config.ts";
import { git } from "./runner-support.ts";

const ROOT = "/v1/projects/p/queue";
const A = "hmu/t1/r1";
const B = "hmu/t1/r2";

/** An origin with `main` and the given Run branches, and the working folder cloned from it. */
function stand(branches: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "hmu-prune-"));
  const origin = join(dir, "origin.git");
  const folder = join(dir, "folder");
  git(dir, ["init", "--bare", origin]);
  git(dir, ["clone", origin, folder]);
  writeFileSync(join(folder, "a.txt"), "a");
  git(folder, ["add", "."]);
  git(folder, ["commit", "-m", "base"]);
  git(folder, ["push", "origin", "HEAD:refs/heads/main"]);
  for (const b of branches) git(folder, ["push", "origin", `HEAD:refs/heads/${b}`]);
  git(folder, ["fetch", "origin", "refs/heads/hmu/*:refs/heads/hmu/*"]);
  const cfg = {
    repos: { site: { url: origin, base: "main", folder } },
    git_env: [],
  } as unknown as RunnerConfig;
  const remote = (b: string) =>
    git(".", ["--git-dir", origin, "rev-parse", "--verify", "--quiet", `refs/heads/${b}`]);
  const local = (b: string) => git(folder, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]);
  const has = (f: () => string) => {
    try {
      return f() !== "";
    } catch {
      return false;
    }
  };
  return {
    dir,
    origin,
    cfg,
    onRemote: (b: string) => has(() => remote(b)),
    inStore: (b: string) => has(() => local(b)),
  };
}

type Stand = ReturnType<typeof stand>;

const request = (branches: [string, boolean][]): runClean.ClosedRequest => ({
  request: "site",
  closed_by: "landed",
  branches: branches.map(([branch, held], i) => ({
    ticket: "site#1",
    ticket_state: "done",
    run: `r${i + 1}`,
    branch,
    held,
    held_by: held ? "site#2" : null,
  })),
});

/** The server: lists what `list()` says, notes each report, and can fail the calls. */
function server(list: () => runClean.ClosedRequest[]) {
  const done: string[] = [];
  const said: string[] = [];
  const call = async (path: string, _body: unknown) => {
    if (path === `${ROOT}/cleanup`) return { requests: list() };
    const m = /\/cleanup\/([^/]+)\/done$/.exec(path);
    if (m === null) throw new Error(`unexpected ${path}`);
    done.push(decodeURIComponent(m[1] as string));
    return { applied: true };
  };
  return { done, said, call };
}

const run = (s: Stand, srv: ReturnType<typeof server>, open: string[] = []) =>
  pruneClosed({
    cfg: s.cfg,
    state: join(s.dir, "state"),
    repo: "site",
    root: ROOT,
    call: srv.call,
    say: (t) => srv.said.push(t),
    pulls: {
      findOpenPull: async (head) =>
        open.includes(head) ? { number: 5, url: "u", head, base: "main", headSha: "h" } : undefined,
    },
  } satisfies Pruning);

test("the Run branches of a landed Request are gone locally and on the remote", async () => {
  const s = stand([A, B]);
  const srv = server(() => [
    request([
      [A, false],
      [B, false],
    ]),
  ]);
  expect(await run(s, srv)).toBe(1);
  for (const b of [A, B]) {
    expect(s.inStore(b)).toBe(false);
    expect(s.onRemote(b)).toBe(false);
  }
  expect(s.onRemote("main")).toBe(true);
  expect(srv.done).toEqual(["site"]);
});

test("the head of an open PR stays; the Request is still reported cleaned", async () => {
  const s = stand([A, B]);
  const srv = server(() => [
    request([
      [A, false],
      [B, false],
    ]),
  ]);
  expect(await run(s, srv, [A])).toBe(1);
  expect(s.inStore(A)).toBe(true);
  expect(s.onRemote(A)).toBe(true);
  expect(s.inStore(B)).toBe(false);
  expect(s.onRemote(B)).toBe(false);
  expect(srv.done).toEqual(["site"]);
});

test("a held branch stays while its Ticket has not landed, and goes in a later pass", async () => {
  const s = stand([A, B]);
  let held = true;
  const srv = server(() => [
    request([
      [A, held],
      [B, false],
    ]),
  ]);
  expect(await run(s, srv)).toBe(0);
  expect(s.inStore(A) && s.onRemote(A)).toBe(true);
  expect(s.inStore(B) || s.onRemote(B)).toBe(false);
  expect(srv.done).toEqual([]);
  held = false;
  expect(await run(s, srv)).toBe(1);
  expect(s.inStore(A) || s.onRemote(A)).toBe(false);
  expect(srv.done).toEqual(["site"]);
});

test("a deletion that fails does not throw and is tried again in the next pass", async () => {
  const s = stand([A]);
  const hook = join(s.origin, "hooks", "pre-receive");
  mkdirSync(join(s.origin, "hooks"), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\necho no >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const srv = server(() => [request([[A, false]])]);
  expect(await run(s, srv)).toBe(0);
  expect(s.onRemote(A)).toBe(true);
  expect(srv.done).toEqual([]);
  expect(srv.said.some((t) => t.includes(A))).toBe(true);
  rmSync(hook);
  expect(await run(s, srv)).toBe(1);
  expect(s.inStore(A) || s.onRemote(A)).toBe(false);
  expect(srv.done).toEqual(["site"]);
});

test("a server without the cleanup route is skipped quietly", async () => {
  const s = stand([A]);
  const srv = server(() => []);
  srv.call = async () => {
    throw ClientError.fromServer({
      code: "not_found",
      message: "no such route",
      hint: "",
      retryable: false,
      refetch: false,
      retry_after_s: null,
      docs: "",
    } as never);
  };
  expect(await run(s, srv)).toBe(0);
  expect(srv.said).toEqual([]);
  expect(s.inStore(A) && s.onRemote(A)).toBe(true);
});
