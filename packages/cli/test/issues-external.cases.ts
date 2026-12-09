/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Issues of external authors, end to end (no Rust counterpart): read from the
// fake GitHub, they wait for a person; no agent reads their words before the
// owner or an admin approves, in the web route or in the CLI; reject cancels.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { EXIT_ERROR } from "../src/index.ts";
import type { FakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import {
  AS,
  api,
  handIn,
  type Json,
  MARK,
  ofIssue,
  open,
  poller,
  S,
  show,
  stand,
} from "./issues-e2e-support.ts";
import { projectId } from "./messaging-support.ts";

setDefaultTimeout(120_000);

const HOLD = "external author, waits for approval";
let fake: FakeGithub | undefined;
afterEach(() => fake?.stop());

/** Shop with a crew, issue #1 by an external author with the mark in its words, polled. */
async function waiting(chat?: string) {
  const h = await Harness.start();
  const s = await stand(h, { issues_intake: true }, { tickets: 1 });
  fake = s.fake;
  open(fake, `Broken ${MARK}`, "mallory", `The page fails: ${MARK}.`);
  // The Coordinator can take only what is in a group it may post in (see issues-auto.e2e.test.ts).
  if (chat === undefined) await poller(h, fake).poll();
  else await handIn(h, fake, chat);
  const r = (await ofIssue(h, 1)) as Json;
  return { h, code: String(r.code), rev: Number(r.rev) };
}

/** Everything the builder and the Coordinator can read of the Request, as text. */
async function agentReads(h: Harness, code: string): Promise<string> {
  const out: string[] = [];
  for (const args of [
    [...AS, "request", "show", code],
    [...AS, "--json", "request", "show", code],
    [...AS, "request", "list"],
    [...AS, "--json", "request", "list"],
    [...AS, "board"],
    [...AS, "waiting"],
    ["--as", "shop/planner", "request", "show", code],
  ])
    out.push(await ok(h, args));
  return out.join("\n");
}

const shaped = async (h: Harness, code: string) => (await show(h, code)).shape ?? null;

test("an external author's issue waits, shown to a person and hidden from agents, until approved on the web", async () => {
  const { h, code, rev } = await waiting("#dev");
  const r = await show(h, code);
  expect(r).toMatchObject({ approval: "pending", state: "inbox", issue_author: "mallory" });
  // A person reads it in full, marked, and finds it among what waits for them.
  const person = await ok(h, [...S, "request", "show", code]);
  expect(person).toContain(MARK);
  expect(person).toContain(`[${HOLD}]`);
  const wait = await ok(h, [...S, "--json", "waiting"]);
  expect(wait).toContain(code);
  expect(wait).toContain(`request approve ${code}`);
  expect(wait).toContain(`request reject ${code}`);
  // No agent reads the words, and the Coordinator's pass finds nothing to take.
  const before = await agentReads(h, code);
  expect(before).not.toContain(MARK);
  expect(before).toContain(HOLD);
  await ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  expect(await shaped(h, code)).toBeNull();
  // Approve on the web route: an ordinary Request, readable by agents, taken by the Coordinator.
  const [status, done] = await api(h, "POST", `/requests/${code}/approve`, { if_rev: rev });
  expect(status).toBe(200);
  expect(done).toMatchObject({ approval: "approved", state: "inbox" });
  const after = await agentReads(h, code);
  expect(after).toContain(MARK);
  expect(after).not.toContain(`[${HOLD}]`);
  // A person takes it into Shaping; the Coordinator reads the words and drafts.
  const moved = await show(h, code);
  await ok(h, [...S, "request", "move", code, "shaping", "--if-rev", String(moved.rev)]);
  await ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  expect(await shaped(h, code)).not.toBeNull();
  // Settled once: a second answer is refused.
  expect((await api(h, "POST", `/requests/${code}/approve`, {}))[0]).toBeGreaterThanOrEqual(400);
});

test("approve by the CLI: an admin may, a plain member and a stale revision may not", async () => {
  const { h, code, rev } = await waiting();
  const id = projectId(h, "shop");
  const dana = await h.tokenFor("dana");
  const bob = await h.tokenFor("bob");
  for (const [name, role] of [
    ["dana", "admin"],
    ["bob", "member"],
  ] as const) {
    const acc = accountByUsername(h.srv.db, name);
    if (acc === null) throw new Error(`no ${name}`);
    h.srv.addProjectMember(id, acc, role);
  }
  // A plain member is refused; the Request still waits.
  expect(await h.runAs(bob, [...S, "request", "approve", code])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("scope.forbidden");
  // A stale revision changes nothing.
  expect(await h.runAs(dana, [...S, "request", "approve", code, "--if-rev", String(rev + 9)])).toBe(
    EXIT_ERROR,
  );
  expect(h.err.take()).toContain("work.stale");
  expect((await show(h, code)).approval).toBe("pending");
  // The admin approves at the revision it saw.
  expect(await h.runAs(dana, [...S, "request", "approve", code, "--if-rev", String(rev)])).toBe(0);
  expect(h.out.take()).toContain(`${code} is in Inbox`);
  expect((await show(h, code)).approval).toBe("approved");
  expect(await agentReads(h, code)).toContain(MARK);
});

test("reject cancels the Request, in the CLI and on the web, and no agent ever reads it", async () => {
  const { h, code, rev } = await waiting();
  const out = await ok(h, [
    ...S,
    "request",
    "reject",
    code,
    "--if-rev",
    String(rev),
    "--note",
    "spam",
  ]);
  expect(out).toContain(`${code} is in Cancelled`);
  expect(await show(h, code)).toMatchObject({ approval: "rejected", state: "cancelled" });
  expect(await agentReads(h, code)).not.toContain(MARK);
  await ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  expect(await shaped(h, code)).toBeNull();
  // A second external issue, rejected on the web route by the owner.
  if (fake === undefined) throw new Error("no fake");
  open(fake, `Second ${MARK}`, "eve", MARK);
  await poller(h, fake).poll();
  const second = (await ofIssue(h, 2)) as Json;
  const [status] = await api(h, "POST", `/requests/${String(second.code)}/reject`, {});
  expect(status).toBe(200);
  expect(await show(h, String(second.code))).toMatchObject({
    approval: "rejected",
    state: "cancelled",
  });
  expect(await agentReads(h, String(second.code))).not.toContain(MARK);
  // Reading the issues again does not bring a rejected one back.
  await poller(h, fake).poll();
  expect((await show(h, code)).state).toBe("cancelled");
});

test("a trusted author's issue is an ordinary Request, readable by agents at once", async () => {
  const h = await Harness.start();
  const s = await stand(h, { issues_intake: true, trusted_authors: ["Alice", "acme"] });
  fake = s.fake;
  open(fake, `Mine ${MARK}`, "alice", `Words: ${MARK}.`);
  await poller(h, fake).poll();
  const r = (await ofIssue(h, 1)) as Json;
  expect(r).toMatchObject({ approval: "none", state: "inbox" });
  expect(await ok(h, [...AS, "request", "show", String(r.code)])).toContain(MARK);
});
