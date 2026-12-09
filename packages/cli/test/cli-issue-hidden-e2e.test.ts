/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The words of an external author's issue reach no agent surface of the
// CLI before a person approves the Request, and all of them after: the
// CLI commands and the MCP tools of an agent, the prompts built from what an
// agent reads, and the real Coordinator run (its prompt and its data file).
// A person reads the Request in full all along, with the mark.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { creds } from "../src/index.ts";
import { coordinatePrompt } from "../src/runner-coordinate.ts";
import { handoffPrompt } from "../src/runner-prompt.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { type Json, mcp } from "./mcp-board-support.ts";
import { agent, policyFor, shopRepo } from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(120_000);

const MARK = "zxq-marker-4711";
const HOLD = "external author, waits for approval";
const TEXT = `The page fails: ${MARK}.`;
const S = ["-p", "shop"];
const AS = ["--as", "shop/builder"];

/** The Coordinator: it keeps what it was told (the prompt and its data file), then asks one question. */
const QUESTION =
  '{"kind":"questions","questions":[{"text":"Which page?","options":["A","B"],"recommended":1}]}';

/** `method path` of project shop as alex, with `body`; its JSON. */
async function api(h: Harness, method: string, path: string, body: unknown): Promise<Json> {
  const r = await fetch(`${h.srv.url}/v1/projects/shop${path}`, {
    method,
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.load(h.configDir())?.token}`,
    },
    body: JSON.stringify(body),
  });
  expect(r.status).toBeLessThan(300);
  return (await r.json()) as Json;
}

/** Project shop with the builder, a Coordinator `planner`, repository `web` linked to GitHub with intake on. */
async function setup(): Promise<Harness> {
  const h = await Harness.start();
  await shopRepo(h, agent(h.dir, "build-none", "exit 12"), [["true"]]);
  const planner = agent(
    h.dir,
    "shape-keep",
    `cp ../coordinator.json '${join(h.dir, "data.json")}'
printf '%s' "$1" > '${join(h.dir, "prompt.txt")}'
printf '%s' '${QUESTION}' > "$HMU_SHAPE_RESULT"`,
  );
  await ok(h, [...S, "agent", "new", "planner", "--roles", "coordinator"]);
  await ok(h, ["agent", "enroll", "shop/planner"]);
  await ok(h, [...S, "group", "add", "dev", "planner"]);
  const key = JSON.parse(
    readFileSync(join(h.configDir(), "agents", "shop", "planner.json"), "utf8"),
  ) as Json;
  await ok(h, [
    ...S,
    ...["runner", "allow", "planner", "--device", String(key.device_id), "--family", "plan"],
  ]);
  policyFor(h, "planner", planner);
  for (const what of ["repo", "profile"])
    await ok(h, ["--as", "shop/planner", "runner", "trust", what, "web", "--yes"]);
  await api(h, "PUT", "/repos/web/link", {
    github: "https://github.com/Acme/Shop",
    issues_intake: true,
  });
  return h;
}

const issue = (h: Harness, number: number, author: string) =>
  api(h, "POST", "/repos/web/issues", {
    chat: "#dev",
    number,
    title: `Broken page ${MARK}`,
    text: TEXT,
    url: `https://github.com/acme/shop/issues/${number}`,
    author,
  });

/** Every CLI command of the builder that can show the Request or its thread, as the text it prints. */
async function cliReads(h: Harness, code: string, thread: string): Promise<string> {
  const out: string[] = [];
  for (const args of [
    ["request", "show", code],
    ["--json", "request", "show", code],
    ["request", "list"],
    ["--json", "request", "list"],
    ["ticket", "list"],
    ["board"],
    ["--json", "board"],
    ["waiting"],
    ["--json", "waiting"],
    ["thread", thread],
    ["chat", "#dev"],
  ])
    out.push(await ok(h, [...AS, ...args]));
  out.push(await ok(h, ["--as", "shop/planner", "request", "show", code]));
  return out.join("\n");
}

/** Every MCP tool of the builder that can show the Request or its thread, as JSON text. */
async function mcpReads(h: Harness, code: string, thread: string): Promise<string> {
  const calls: [string, unknown][] = [
    ["request_show", { code }],
    ["request_list", {}],
    ["ticket_list", {}],
    ["board", {}],
    ["waiting", {}],
    ["thread", { id: thread }],
    ["chat", { chat: "#dev" }],
  ];
  const got = await mcp(h, calls);
  expect(got).toHaveLength(calls.length);
  return JSON.stringify(got);
}

/** The prompts built from what the builder reads: the Ticket brief and the Coordinator's job. */
async function prompts(h: Harness, code: string): Promise<string> {
  const shown = JSON.parse(await ok(h, [...AS, "--json", "request", "show", code])) as Json;
  const ticket = { name: `${code}#1`, title: "Fix it", text: "", criteria: [] };
  const brief = handoffPrompt("shop/builder", { ticket, request: shown, run: {} }, "/r/report.md");
  const job = {
    job: { link: "L", ask: "A", message: "M", fence: 1 },
    question: { text: "Which?", author: "planner", author_project: "shop" },
    ticket,
    request: shown,
    thread: [],
  };
  return `${brief}\n${coordinatePrompt(job, "/r/reply.txt")}`;
}

test("a pending issue Request reaches no agent surface before approval, and all of them after", async () => {
  const h = await setup();
  const made = await issue(h, 1, "mallory");
  const [code, thread] = [String(made.code), String(made.thread_id)];
  expect(made).toMatchObject({ approval: "pending", state: "inbox" });
  h.out.take();

  // The Coordinator's pass finds nothing to take: its program never runs.
  await ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  expect(existsSync(join(h.dir, "prompt.txt"))).toBe(false);
  expect(existsSync(join(h.dir, "data.json"))).toBe(false);

  // Before approval: the CLI, the MCP tools and the prompts say nothing of it.
  const before = [
    await cliReads(h, code, thread),
    await mcpReads(h, code, thread),
    await prompts(h, code),
  ];
  for (const text of before) expect(text).not.toContain(MARK);
  expect(before[0]).toContain(`[${HOLD}]`);
  expect(before[1]).toContain(HOLD);

  // A person reads it in full, with the mark.
  const person = await ok(h, [...S, "request", "show", code]);
  expect(person).toContain(MARK);
  expect(person).toContain(TEXT);
  expect(person).toContain(`[${HOLD}]`);
  expect(await ok(h, [...S, "request", "list"])).toContain(`Broken page ${MARK}`);
  expect(await ok(h, [...S, "request", "list"])).toContain(`[${HOLD}]`);
  const waiting = await ok(h, [...S, "waiting"]);
  expect(waiting).toContain(MARK);
  expect(waiting).toContain("approval");

  // Approve: everything an agent reads carries the words, unchanged.
  await api(h, "POST", `/requests/${code}/approve`, { if_rev: made.rev });
  const after = [
    await cliReads(h, code, thread),
    await mcpReads(h, code, thread),
    await prompts(h, code),
  ];
  expect(after[0]).toContain(`Broken page ${MARK}`);
  expect(after[0]).toContain(TEXT);
  expect(after[1]).toContain(`Broken page ${MARK}`);
  expect(after[1]).toContain(TEXT);
  expect(after[2]).toContain(`Broken page ${MARK}`);
  expect(after[2]).toContain(TEXT);
  expect(after[0]).not.toContain(`[${HOLD}]`);

  // The Coordinator takes it now: the data file it reads has the words.
  await ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  const data = readFileSync(join(h.dir, "data.json"), "utf8");
  expect(data).toContain(`Broken page ${MARK}`);
  expect(data).toContain(TEXT);
  expect(readFileSync(join(h.dir, "prompt.txt"), "utf8")).toContain("coordinator.json");
});

test("a trusted author's Request is taken by the Coordinator without approval", async () => {
  const h = await setup();
  const made = await issue(h, 2, "ACME");
  expect(made).toMatchObject({ approval: "none", title: `Broken page ${MARK}` });
  await ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  expect(readFileSync(join(h.dir, "data.json"), "utf8")).toContain(TEXT);
});
