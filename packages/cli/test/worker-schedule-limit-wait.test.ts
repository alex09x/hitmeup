/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Real worker passes (`worker run --once`, each a fresh worker, so also a
// restart) with a Ticket in Review: the build was made by beta (openai) while
// the only reviewer of another family, alpha (anthropic), is under its
// threshold. No review Run is made over several passes and one line says so;
// raising alpha's stored week gives a review Run on the next pass.

import { expect, setDefaultTimeout, test } from "bun:test";
import { save } from "../src/route-quota.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { catalogPath, setup, show, team, web } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Json = Record<string, unknown>;
const runsOf = (t: Json) => (t.runs as Json[] | undefined) ?? [];

test("a codex-style build waits in Review while the only other-family reviewer is under; a raised week starts the review", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  const week = (left: number) =>
    save(h.configDir(), "alpha", {
      weekly_left: left,
      resets_at: Math.floor(Date.now() / 1000) + 3600,
      at: Date.now(),
    });
  // alpha is under its 5 % floor from the start: beta builds.
  week(0.04);
  // Every pass is a fresh worker; all that it says is kept.
  const said: string[] = [];
  const pass = async () => {
    said.push(await ok(h, ["worker", "run", "--once"]));
  };
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", "site"]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await pass();
    draft = await show(h, "shop", "request", "site");
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  expect((draft.shape as Json).status).toBe("draft");
  await ok(h, ["-p", "shop", "request", "move", "site", "building", "--if-rev", String(draft.rev)]);

  let ticket: Json = {};
  for (let i = 0; i < 20; i++) {
    await pass();
    ticket = await show(h, "shop", "ticket", "site#1");
    if (ticket.state === "review") break;
  }
  expect(ticket.state).toBe("review");
  // Built by beta (openai): the said log below names that family.
  expect(runsOf(ticket).map((r) => r.purpose)).toEqual(["build"]);
  // Several more passes, each a restarted worker: no Run, no new line, same column.
  for (let i = 0; i < 4; i++) await pass();
  ticket = await show(h, "shop", "ticket", "site#1");
  expect(ticket.state).toBe("review");
  expect(runsOf(ticket).map((r) => r.purpose)).toEqual(["build"]);
  const lines = (s: string) =>
    said
      .join("")
      .split("\n")
      .filter((l) => l.includes(s));
  expect(lines("waiting for a weekly limit (review:openai)")).toHaveLength(1);
  expect(lines("weekly limit wait ended")).toHaveLength(0);

  // The stored week rises over the threshold: the next pass makes the review Run.
  week(1);
  for (let i = 0; i < 20; i++) {
    await pass();
    ticket = await show(h, "shop", "ticket", "site#1");
    if (runsOf(ticket).some((r) => r.purpose === "review")) break;
  }
  const review = runsOf(ticket).find((r) => r.purpose === "review") as Json;
  expect(review).toBeDefined();
  expect(said.join("")).toContain("started with alpha");
  expect(lines("weekly limit wait ended (review:openai)")).toHaveLength(1);
  expect(lines("waiting for a weekly limit (review:openai)")).toHaveLength(1);
});

test("a Ticket built by a family that left the team gets no review while every reviewer is held; one Run when a week rises", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  const week = (left: number) =>
    save(h.configDir(), "alpha", {
      weekly_left: left,
      resets_at: Math.floor(Date.now() / 1000) + 3600,
      at: Date.now(),
    });
  week(0.04);
  const pass = async () => {
    await ok(h, ["worker", "run", "--once"]);
  };
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", "site"]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await pass();
    draft = await show(h, "shop", "request", "site");
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  await ok(h, ["-p", "shop", "request", "move", "site", "building", "--if-rev", String(draft.rev)]);
  let ticket: Json = {};
  for (let i = 0; i < 20; i++) {
    await pass();
    ticket = await show(h, "shop", "ticket", "site#1");
    if (ticket.state === "review") break;
  }
  expect(ticket.state).toBe("review");
  expect(runsOf(ticket).map((r) => r.purpose)).toEqual(["build"]);

  // beta (openai), which built it, leaves the team: alpha, the only reviewer, is under its week.
  const path = catalogPath(h);
  await web(h, "DELETE", `${path}/beta?if_rev=${(await web(h, "GET", path)).rev}`);
  await ok(h, ["worker", "report"]);
  for (let i = 0; i < 5; i++) await pass();
  ticket = await show(h, "shop", "ticket", "site#1");
  expect(ticket.state).toBe("review");
  expect(runsOf(ticket).map((r) => r.purpose)).toEqual(["build"]);

  // The stored week rises: exactly one review Run.
  week(1);
  for (let i = 0; i < 20; i++) {
    await pass();
    ticket = await show(h, "shop", "ticket", "site#1");
    if (runsOf(ticket).some((r) => r.purpose === "review")) break;
  }
  for (let i = 0; i < 2; i++) await pass();
  ticket = await show(h, "shop", "ticket", "site#1");
  expect(runsOf(ticket).filter((r) => r.purpose === "review")).toHaveLength(1);
});

test("a wait that moves from a family to the whole review role and back is one wait across restarted passes", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  const week = (tool: string, left: number) =>
    save(h.configDir(), tool, {
      weekly_left: left,
      resets_at: Math.floor(Date.now() / 1000) + 3600,
      at: Date.now(),
    });
  const said: string[] = [];
  const pass = async () => {
    said.push(await ok(h, ["worker", "run", "--once"]));
  };
  week("alpha", 0.04);
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", "site"]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await pass();
    draft = await show(h, "shop", "request", "site");
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  await ok(h, ["-p", "shop", "request", "move", "site", "building", "--if-rev", String(draft.rev)]);
  let ticket: Json = {};
  for (let i = 0; i < 20; i++) {
    await pass();
    ticket = await show(h, "shop", "ticket", "site#1");
    if (ticket.state === "review") break;
  }
  expect(ticket.state).toBe("review");
  const noReview = async () => {
    ticket = await show(h, "shop", "ticket", "site#1");
    expect(runsOf(ticket).map((r) => r.purpose)).toEqual(["build"]);
  };
  for (let i = 0; i < 2; i++) await pass();
  // The second reviewer drops under its threshold: the whole role waits.
  week("beta", 0.04);
  for (let i = 0; i < 3; i++) await pass();
  await noReview();
  // It recovers: back to the family wait.
  week("beta", 1);
  for (let i = 0; i < 3; i++) await pass();
  await noReview();
  const lines = (s: string) =>
    said
      .join("")
      .split("\n")
      .filter((l) => l.includes(s));
  // (beta under its week also holds shape and build: only the review lines count.)
  expect(lines("weekly limit wait ended (review")).toHaveLength(0);
  expect(lines("waiting for a weekly limit (review")).toHaveLength(1);

  week("alpha", 1);
  for (let i = 0; i < 20; i++) {
    await pass();
    ticket = await show(h, "shop", "ticket", "site#1");
    if (runsOf(ticket).some((r) => r.purpose === "review")) break;
  }
  for (let i = 0; i < 2; i++) await pass();
  ticket = await show(h, "shop", "ticket", "site#1");
  expect(runsOf(ticket).filter((r) => r.purpose === "review")).toHaveLength(1);
  expect(lines("weekly limit wait ended (review")).toHaveLength(1);
  expect(lines("waiting for a weekly limit (review")).toHaveLength(1);
});
