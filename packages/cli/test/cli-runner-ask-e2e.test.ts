/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run that ends with an ask (no Rust reference): the stub agent
// writes `ask.json` instead of a change; the Runner ends the Run through the
// server's ask path (Ticket waits in Backlog, Run done, no failure), and an
// ask that names no project, no title or an unlinked project is a clear error.

import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "./harness.ts";
import { linkedPair, ok } from "./linked-support.ts";
import { agent, pass, shop, ticket } from "./runner-support.ts";

setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

/** The program that keeps its prompt, then writes `json` as its ask. */
const asking = (a: Harness, json: string) =>
  agent(
    a.dir,
    "asker",
    `for x; do last="$x"; done; printf %s "$last" > "${join(a.dir, "prompt.txt")}"\n` +
      `printf '%s' '${json}' > "$(dirname "$HMU_RUN_REPORT")/ask.json"`,
  );

/**
 * A shop (project `shop` with a Ready Ticket and a runner) linked to project `ops` on a second
 * server; its program asks what `json` says of the alias `ops` has in `shop`.
 */
async function pair(json: (alias: string) => string): Promise<[Harness, string]> {
  const [a, b] = await linkedPair();
  await shop(a, asking(a, "{}"), []);
  expect(await b.login()).toBe(0);
  await ok(b, ["project", "new", "ops"]);
  await ok(a, ["-p", "shop", "group", "new", "review"]);
  const out = await ok(a, ["-p", "shop", "link", "invite", "--share", "#review"]);
  const code = out.split("\n").find((l) => l.startsWith("hmu-link:"));
  if (code === undefined) throw new Error(out);
  await ok(b, ["-p", "ops", "link", "accept", code]);
  const ls = await ok(a, ["-p", "shop", "link", "ls"]);
  const alias = /^(\S+)/m.exec(ls)?.[1] ?? "";
  expect(alias).not.toBe("");
  asking(a, json(alias));
  return [a, alias];
}

test("a Run that ends with an ask waits like a human ask, and is no failure", async () => {
  const [a, alias] = await pair(
    (n) => `{"project":"${n}","title":"Need an API","text":"Add /v1/x"}`,
  );
  const [code, out] = await pass(a);
  expect(code).toBe(0);
  expect(out).toContain("ended; the Ticket is in backlog");
  expect(out).not.toContain("failed");
  // The hand-off named the linked project.
  const prompt = readFileSync(join(a.dir, "prompt.txt"), "utf8");
  expect(prompt).toContain(`can take an ask: ${alias}.`);
  const t = await ticket(a);
  expect(t.state).toBe("backlog");
  expect(((t.runs as Json[])[0] as Json).state).toBe("done");
  expect((t.ask as Json).open).toBe(true);
});

test("an ask with no project, no title or an unlinked project is a clear error", async () => {
  const cases: [(n: string) => string, string][] = [
    [() => '{"title":"T","text":"x"}', "names no project"],
    [(n) => `{"project":"${n}","text":"x"}`, "has no title"],
    [() => '{"project":"nobody","title":"T"}', "not a linked project"],
  ];
  for (const [json, why] of cases) {
    const [a] = await pair(json);
    const [code, out] = await pass(a);
    expect(code).toBe(0);
    expect(out).toContain("failed");
    expect(out).toContain(why);
  }
});
