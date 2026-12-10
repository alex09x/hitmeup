/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker prune [--project P]` (no Rust counterpart): the one-off Run branch
// cleanup in the Queue role's slot of a worker.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { git } from "./runner-support.ts";
import { setup, show, step, team } from "./worker-team-support.ts";

setDefaultTimeout(480_000);

type Json = Record<string, unknown>;

const cleaned = (h: Harness): number => {
  const c = new Database(getProjectDb(h.srv.state.projects, projectId(h, "shop")).path);
  try {
    return (
      c.query<{ n: number }, []>("SELECT count(*) AS n FROM work_branches_cleaned").get()?.n ?? 0
    );
  } finally {
    c.close();
  }
};

const forget = (h: Harness): void => {
  const c = new Database(getProjectDb(h.srv.state.projects, projectId(h, "shop")).path);
  try {
    c.run("DELETE FROM work_branches_cleaned");
  } finally {
    c.close();
  }
};

test("hmu worker prune removes the branches of a closed Request, names the project, and a second run removes nothing", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", "site"]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await step(h);
    draft = await show(h, "shop", "request", "site");
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  await ok(h, [
    ...["-p", "shop", "request", "move", "site", "building"],
    ...["--if-rev", String(draft.rev)],
  ]);
  let ticket: Json = {};
  for (let i = 0; i < 80; i++) {
    await step(h);
    ticket = await show(h, "shop", "ticket", "site#1");
    if (ticket.state === "done") break;
  }
  expect(ticket.state).toBe("done");
  const build = (ticket.runs as Json[]).find((r) => r.purpose === "build") as Json;
  const branch = String(build.ref).replace("refs/heads/", "");
  const onRemote = () => git(h.dir, ["--git-dir", origin, "for-each-ref", `refs/heads/${branch}`]);
  const restore = () => {
    git(h.dir, [
      ...["--git-dir", origin, "update-ref", `refs/heads/${branch}`],
      String(build.head_sha),
    ]);
    forget(h);
  };
  const prune = async (...args: string[]) => {
    const status = await h.run(["worker", "prune", ...args], { ...h.vars, HMU_WORKER_ANY_OS: "1" });
    return [status, h.out.take()] as const;
  };

  // c2: a project that does not exist, or has no Queue role here, is an error; nothing is pruned.
  restore();
  const [missing, said0] = await prune("--project", "nowhere");
  expect(missing).not.toBe(EXIT_OK);
  expect(said0).not.toContain("Run branches: removed");
  expect(onRemote()).toContain(branch);

  // c1: all projects; one line, the project and the tally.
  const [first, out1] = await prune();
  expect(first).toBe(EXIT_OK);
  expect(out1).toMatch(/^shop: Run branches: removed 1, kept 0/m);
  expect(onRemote()).toBe("");
  expect(cleaned(h)).toBe(1);

  // c2: the named project only; a second run removes nothing and exits 0.
  const [second, out2] = await prune("--project", "shop");
  expect(second).toBe(EXIT_OK);
  expect(out2).toMatch(/^shop: Run branches: removed 0, kept 0/m);
});
