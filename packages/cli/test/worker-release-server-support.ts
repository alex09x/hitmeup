/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A real server with group g1 of project shop waiting for its release Run,
// behind a front on loopback that the release lane's real client talks to.
// The front passes every request to the server, and a test can make it hold
// the claims, lose the answer of a claim the server applied, or answer the
// first interrupted reports with 500. A fake outside state stands for the
// release's effects (git tag, GitHub Release, binaries): each made thing is a
// file, and every making is counted.

import { afterAll } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@hitmeup/client";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { get, post } from "@hitmeup/server/test/board.ts";
import { machineOf, sessionOf } from "@hitmeup/server/test/catalog.ts";
import { queueDevice } from "@hitmeup/server/test/queue.ts";
import { ready } from "@hitmeup/server/test/runs.ts";
import { call, type Json, ok, team } from "@hitmeup/server/test/team.ts";
import { write } from "@hitmeup/store/src/conn.ts";

const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const never = new Promise<never>(() => {});

export interface Front {
  /** The real client of the release lane, as the machine. */
  client: Client;
  /** While set, a claim waits for it before it reaches the server. */
  hold: Promise<void> | undefined;
  /** Called when a claim arrives at the front, before it is held or passed on. */
  onClaim: () => void;
  /** Called once the server answered a claim. */
  afterClaim: () => void;
  /** The answer of a claim is never sent back. */
  loseClaimAnswers: boolean;
  /** How many interrupted reports are answered 500 (they never reach the server). */
  failInterrupted: number;
  /** Each request with its body and the answer the client got (undefined: none). */
  log: { path: string; body: unknown; status?: number; answer?: unknown }[];
}

/** Group g1 merged, its issue closed, on the old per-group path: `releasing`, its job listed with attempt 1. */
export async function releasing() {
  const t = await team();
  await ready(t);
  const lander = await queueDevice(t, "lander", 3);
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  write(getProjectDb(t.srv.state.projects, t.pid), (c) => {
    c.run("UPDATE work_requests SET issue_number=41 WHERE code='site'");
    c.run("UPDATE work_tickets SET state='done'");
    c.run("UPDATE work_requests SET state='done'");
  });
  const rules = { base: 0, text: "Release: tag, GitHub Release, binaries.", keys: ["runbook"] };
  await ok(call(t.srv, "PUT", "/v1/projects/shop/rules", t.alex, rules));
  for (const [key, value] of [
    ["release_after_group_merge", true],
    ["release_rules_keys", ["runbook"]],
  ] as const)
    await ok(call(t.srv, "PUT", `/v1/projects/shop/settings/${key}`, t.alex, { value }));
  const send = (report: Json) =>
    ok(post(t, lander, "/queue/groups/g1/report", { repo: "web", report }));
  await ok(post(t, lander, "/queue/groups", { repo: "web" }));
  await send({
    kind: "diff",
    head: H1,
    diff: "d\n",
    tickets: [{ ticket: "site#1", files: ["a"] }],
  });
  await ok(
    call(t.srv, "POST", "/v1/worker/projects/shop/groups/g1/review", machine, {
      head: H1,
      pass: true,
      findings: [],
    }),
  );
  await send({ kind: "pr", head: H1, number: 5, url: "https://github.com/Acme/Shop/pull/5" });
  await send({ kind: "ci_green", head: H1 });
  await send({ kind: "merged", sha: H2 });
  await send({ kind: "issue_closed", number: 41 });
  // The old per-group path: g1 was releasing when the train came (`for_train` 0).
  write(getProjectDb(t.srv.state.projects, t.pid), (c) =>
    c.run("UPDATE request_groups SET state='releasing', for_train=0 WHERE code='g1'"),
  );
  const group = () => get(t, t.alex, "/request-groups/g1");
  const jobs = async () =>
    (await ok(call(t.srv, "GET", "/v1/worker/group-release-jobs", machine))).items as Json[];
  return { t, machine, group, jobs, front: front(t.srv.send, machine) };
}

/** The front of `send` (the server's router) on loopback, for `token`. */
function front(send: (path: string, init: RequestInit) => Promise<Response>, token: string) {
  const f: Front = {
    client: undefined as unknown as Client,
    hold: undefined,
    onClaim: () => {},
    afterClaim: () => {},
    loseClaimAnswers: false,
    failInterrupted: 0,
    log: [],
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const path = `${u.pathname}${u.search}`;
      const text = req.method === "GET" ? "" : await req.text();
      const entry: Front["log"][number] = {
        path,
        body: text === "" ? undefined : JSON.parse(text),
      };
      f.log.push(entry);
      const claim = path.endsWith("/release/start");
      const interrupted = (entry.body as Json | undefined)?.interrupted === true;
      if (path.endsWith("/release") && interrupted && f.failInterrupted > 0) {
        f.failInterrupted -= 1;
        entry.status = 500;
        const error = { code: "internal", message: "The server failed." };
        return Response.json({ error }, { status: 500 });
      }
      if (claim) {
        f.onClaim();
        if (f.hold !== undefined) await f.hold;
      }
      const res = await send(path, {
        method: req.method,
        headers: req.headers,
        ...(text === "" ? {} : { body: text }),
      });
      entry.status = res.status;
      const answer = await res.clone().text();
      entry.answer = answer === "" ? undefined : JSON.parse(answer);
      if (claim) {
        f.afterClaim();
        if (f.loseClaimAnswers) {
          delete entry.status;
          return never;
        }
      }
      return res;
    },
  });
  afterAll(() => server.stop(true));
  f.client = new Client(`http://127.0.0.1:${server.port}`).withToken(token);
  return f;
}

/** The rules' entry, as the machine's rules source gives it. */
export const resolveRunbook = async <J extends { rules?: unknown }>(j: J): Promise<J> => ({
  ...j,
  rules: {
    ...(j.rules as object),
    entries: [{ key: "runbook", status: "found", text: "Tag, GitHub Release, binaries." }],
  },
});

/** The fake outside state of a release: things made (tag, GitHub Release, binaries), each making counted. */
export function outside() {
  const dir = mkdtempSync(join(tmpdir(), "hmu-release-outside-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const made: string[] = [];
  return {
    has: (thing: string) => existsSync(join(dir, thing)),
    make(thing: string) {
      made.push(thing);
      writeFileSync(join(dir, thing), "made\n");
    },
    /** How often each thing was made. */
    count: (thing: string) => made.filter((m) => m === thing).length,
  };
}

/** The release steps, in order: what the rules ask for. */
const STEPS = ["tag", "github-release", "binaries"];

/**
 * The agent of a later attempt: it checks the outside state of every step and
 * makes only what is missing; its answer lists each step.
 */
export function verifier(out: ReturnType<typeof outside>, prompts: string[]) {
  return async (prompt: string) => {
    prompts.push(prompt);
    const steps = STEPS.map((name) => {
      if (out.has(name)) return { name, detail: "already done, checked outside" };
      out.make(name);
      return { name, detail: "made" };
    });
    return { text: JSON.stringify({ ok: true, steps }) };
  };
}
