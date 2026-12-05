/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A lead agent (role coordinator) works on the board through `hmu mcp` against
// a real server, as far as the board's rights let an agent go. It makes the
// Request, moves it to shaping, reads the plan, reads the candidate's change.
// The two steps that are only a person's (the plan accepted: shaping>building,
// the Ticket accepted: review>accepted) are refused to it with the server's
// code and change nothing; the person then makes each through the CLI.

import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { serveMcp } from "../src/mcp.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { type Json, outcomes, requests } from "./mcp-board-support.ts";
import { agent, pass, shopRepo } from "./runner-support.ts";

setDefaultTimeout(120_000);

const S = ["-p", "shop"];

// ---- The agent's steps: MCP tool calls of shop/lead, nothing else. ----

/** One tool call of the lead agent through `hmu mcp`: its JSON, or the tool error's body. */
async function lead(
  h: Harness,
  tool: string,
  args: unknown,
): Promise<{ ok: Json } | { err: Json }> {
  async function* input(): AsyncIterable<string> {
    for (const r of requests([[tool, args]])) yield JSON.stringify(r);
  }
  await serveMcp(h.env(), "shop/lead", input());
  const [r] = outcomes(h.out.take(), 1);
  if (r === undefined) throw new Error(`${tool}: no answer`);
  return r;
}

async function leadOk(h: Harness, tool: string, args: unknown): Promise<Json> {
  const r = await lead(h, tool, args);
  if ("err" in r) throw new Error(`${tool} refused: ${JSON.stringify(r.err)}`);
  return r.ok;
}

async function leadRefused(h: Harness, tool: string, args: unknown): Promise<string> {
  const r = await lead(h, tool, args);
  if ("ok" in r) throw new Error(`${tool} was not refused: ${JSON.stringify(r.ok)}`);
  return String(r.err.code);
}

// ---- Setup, not the agent's: the project, the Runner and the person's own steps. ----

/** The project, a real remote, a Runner agent `builder` that writes index.html, and the lead agent. */
async function setUp(): Promise<Harness> {
  const h = await Harness.start();
  const build = agent(h.dir, "build", "printf '<h1>Page</h1>\\n' > index.html");
  await shopRepo(h, build, [["test", "-f", "index.html"]]);
  await ok(h, [...S, "agent", "new", "lead", "--roles", "coordinator"]);
  await ok(h, ["agent", "enroll", "shop/lead"]);
  await ok(h, [...S, "group", "add", "dev", "lead"]);
  h.out.take();
  return h;
}

/** The person writes the plan (the spec) of Request `code`. */
async function personWritesPlan(h: Harness, code: string): Promise<void> {
  const spec = join(h.dir, "PLAN.md");
  writeFileSync(spec, "Goal: one page with a heading.\n");
  await ok(h, [...S, "request", "spec", code, "--file", spec]);
}

/** The person creates the Ticket and the Runner builds the candidate: the Ticket is in review. */
async function candidateMade(h: Harness): Promise<void> {
  await ok(h, [
    ...S,
    ...["ticket", "new", "site", "Write the page", "-c", "index.html opens", "--profile", "web"],
  ]);
  await ok(h, [...S, "ticket", "move", "site#1", "ready"]);
  expect((await pass(h))[0]).toBe(0);
  h.out.take();
}

test("a lead agent drives the board through MCP up to the person's two decisions", async () => {
  const h = await setUp();

  // 1. The agent: a Request, shaping.
  const made = await leadOk(h, "request_new", {
    chat: "#dev",
    title: "Site: a page",
    code: "site",
  });
  expect([made.code, made.state, made.created_by]).toEqual(["site", "inbox", "lead"]);
  const shaping = await leadOk(h, "request_move", { code: "site", to: "shaping" });
  expect(shaping.state).toBe("shaping");

  // Setup: the plan appears (the person writes it).
  await personWritesPlan(h, "site");

  // The agent reads the plan.
  const planned = await leadOk(h, "request_show", { code: "site" });
  expect(JSON.stringify(planned)).toContain("Goal: one page with a heading.");
  const rr = Number(planned.rev);

  // 2. The agent may not accept the plan: refused with the server's code, nothing changes.
  expect(await leadRefused(h, "request_move", { code: "site", to: "building", if_rev: rr })).toBe(
    "work.move_refused",
  );
  const still = await leadOk(h, "request_show", { code: "site" });
  expect([still.state, still.rev]).toEqual(["shaping", rr]);

  // Setup: the person accepts the plan through the CLI; the Runner makes the candidate.
  await ok(h, [...S, "request", "move", "site", "building", "--if-rev", String(rr)]);
  await candidateMade(h);

  // 3. The agent reads the Ticket and the change of its candidate.
  const t = await leadOk(h, "ticket_show", { name: "site#1" });
  expect(t.state).toBe("review");
  const d = await leadOk(h, "ticket_diff", { name: "site#1" });
  expect((d.files as Json[]).map((f) => `${f.status} ${f.path}`)).toEqual(["A index.html"]);
  expect(String(d.patch)).toContain("+<h1>Page</h1>");
  expect(d.truncated).toBe(false);
  const tr = Number(t.rev);

  // 4. The agent may not accept the Ticket: refused, nothing changes.
  expect(await leadRefused(h, "ticket_accept", { name: "site#1", if_rev: tr })).toBe(
    "work.move_refused",
  );
  const same = await leadOk(h, "ticket_show", { name: "site#1" });
  expect([same.state, same.rev]).toEqual(["review", tr]);

  // Setup: the person accepts the Ticket through the CLI.
  await ok(h, [...S, "ticket", "accept", "site#1", "--if-rev", String(tr)]);
  const done = await leadOk(h, "ticket_show", { name: "site#1" });
  expect(done.state).toBe("accepted");
});
