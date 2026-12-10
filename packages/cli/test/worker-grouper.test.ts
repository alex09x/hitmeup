/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's grouper, against a real server and the fake GitHub: the batch
// of one poll is given to an agent (a stub that answers what the test says),
// a valid decision makes groups with their reasons, an invalid one is refused
// and tried again with the refusal told, and after the allowed attempts every
// Request becomes a group of its own. The agent runs for the grouper role's
// effective time limit.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { Client } from "@hitmeup/client";
import { login } from "../src/worker-auth.ts";
import { ATTEMPTS, groupPrompt, parseGroups, serveGroupers } from "../src/worker-grouper.ts";
import { loadMachine } from "../src/worker-state.ts";
import type { FakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { api, open, poller, requests, setGrouping, stand } from "./issues-e2e-support.ts";

setDefaultTimeout(120_000);

let fake: FakeGithub | undefined;
afterEach(() => fake?.stop());

type Json = Record<string, unknown>;

/** A stand with four issues polled into one unsorted batch; `max` is the size limit, the grouper may run 77 s. */
async function start(max = 5) {
  const h = await Harness.start();
  const s = await stand(h, { issues_intake: true });
  fake = s.fake;
  await setGrouping(h, true);
  for (const [k, v] of [
    ["group_max_issues", max],
    ["run_limit_grouper_s", 77],
  ] as const)
    await api(h, "PUT", `/settings/${k}`, { value: v });
  open(s.fake, "Login page is broken", "acme", "The login button does nothing.");
  open(s.fake, "Login page typo", "acme", "Says 'Singin'.");
  open(s.fake, "Billing totals are wrong", "acme", "Tax is added twice.");
  open(s.fake, "Docs link is dead", "acme", "README points nowhere.");
  const p = poller(h, s.fake);
  expect(await p.poll()).toBe(4);
  if (loadMachine(h.configDir()) === undefined) throw new Error("no machine");
  const [c] = await login(
    loadMachine(h.configDir()) as NonNullable<ReturnType<typeof loadMachine>>,
  );
  const codes = new Map((await requests(h)).map((r) => [r.issue_number as number, String(r.code)]));
  const groups = async () => ((await api(h, "GET", "/request-groups"))[1].items ?? []) as Json[];
  const names = (g: Json) => ((g.requests ?? []) as Json[]).map((r) => r.code);
  return { h, c: c as Client, codes, groups, names };
}

const answer = (groups: { requests: string[]; reason: string }[]) => JSON.stringify({ groups });

test("a valid decision makes the groups the grouper chose, each with its reason; the run has the role's time limit", async () => {
  const s = await start();
  const [a, b, c, d] = [1, 2, 3, 4].map((n) => s.codes.get(n) as string) as [
    string,
    string,
    string,
    string,
  ];
  const seen: { prompt: string; timeoutS: number }[] = [];
  const n = await serveGroupers(s.c, async (prompt, timeoutS) => {
    seen.push({ prompt, timeoutS });
    return {
      text: `Here you go:\n${answer([
        { requests: [a, b], reason: "Both fix the login page." },
        { requests: [c], reason: "Alone: billing." },
        { requests: [d], reason: "Alone: docs." },
      ])}`,
    };
  });
  expect(n).toBe(1);
  // One run, with the grouper's effective limit, and every issue's title and text in its prompt.
  expect(seen).toHaveLength(1);
  expect(seen[0]?.timeoutS).toBe(77);
  for (const w of ["Login page is broken", "The login button does nothing.", "Tax is added twice."])
    expect(seen[0]?.prompt).toContain(w);
  expect(seen[0]?.prompt).toContain("at most 5 issues");
  const made = await s.groups();
  expect(made.map((g) => [g.reason, s.names(g)])).toEqual([
    ["Both fix the login page.", [a, b]],
    ["Alone: billing.", [c]],
    ["Alone: docs.", [d]],
  ]);
  // Decided: nothing waits, so nothing runs again.
  expect(await serveGroupers(s.c, async () => ({ text: "" }))).toBe(0);
});

test("invalid answers are refused whole and tried again with the refusal told; a valid one then goes through", async () => {
  const s = await start(2);
  const [a, b, c, d] = [1, 2, 3, 4].map((n) => s.codes.get(n) as string) as [
    string,
    string,
    string,
    string,
  ];
  const prompts: string[] = [];
  const replies = [
    // Leaves out d.
    answer([
      { requests: [a, b], reason: "x" },
      { requests: [c], reason: "y" },
    ]),
    // Repeats a, and the second group exceeds nothing.
    answer([
      { requests: [a, b], reason: "x" },
      { requests: [a, c], reason: "y" },
      { requests: [d], reason: "z" },
    ]),
    // Valid.
    answer([
      { requests: [a, b], reason: "login" },
      { requests: [c, d], reason: "rest" },
    ]),
  ];
  let k = 0;
  await serveGroupers(s.c, async (prompt) => {
    prompts.push(prompt);
    // Before each retry nothing was made from the refused answer.
    if (k > 0) expect(await s.groups()).toEqual([]);
    return { text: replies[k++] ?? "" };
  });
  expect(k).toBe(3);
  expect(prompts[0]).not.toContain("previous answer was refused");
  expect(prompts[1]).toContain("previous answer was refused");
  expect(prompts[1]).toContain("left out");
  expect(prompts[2]).toContain("more than once");
  expect((await s.groups()).map((g) => [g.reason, s.names(g)])).toEqual([
    ["login", [a, b]],
    ["rest", [c, d]],
  ]);
});

test("an answer over the size limit is refused", async () => {
  const s = await start(2);
  const all = [1, 2, 3, 4].map((n) => s.codes.get(n) as string);
  const prompts: string[] = [];
  await serveGroupers(s.c, async (prompt) => {
    prompts.push(prompt);
    return { text: prompts.length === 1 ? answer([{ requests: all, reason: "all" }]) : "no" };
  });
  expect(prompts[1]).toContain("at most 2 per group");
});

test("after the allowed attempts each Request is a group of its own, the reason saying grouping failed", async () => {
  const s = await start();
  let runs = 0;
  const said: string[] = [];
  const n = await serveGroupers(
    s.c,
    async () => {
      runs += 1;
      // A failed agent, then words with no JSON, then an empty decision.
      if (runs === 1) return { text: "", failed: "the agent timed out" };
      return { text: runs === 2 ? "I could not decide." : '{"groups": []}' };
    },
    (l) => said.push(l),
  );
  expect(n).toBe(1);
  expect(runs).toBe(ATTEMPTS);
  expect(said).toHaveLength(ATTEMPTS);
  const made = await s.groups();
  expect(made).toHaveLength(4);
  for (const g of made) {
    expect(s.names(g)).toHaveLength(1);
    expect(String(g.reason)).toContain("Grouping failed");
  }
  expect(new Set(made.flatMap((g) => s.names(g)))).toEqual(new Set(s.codes.values()));
  expect(await serveGroupers(s.c, async () => ({ text: "" }))).toBe(0);
});

test("answers the server's schema refuses (an empty group, an empty reason) are retried, then fall back", async () => {
  const s = await start();
  let runs = 0;
  await serveGroupers(s.c, async () => {
    runs += 1;
    return {
      text: answer(
        runs === 1
          ? [{ requests: [], reason: "nothing" }]
          : [{ requests: [...s.codes.values()], reason: "" }],
      ),
    };
  });
  expect(runs).toBe(ATTEMPTS);
  const made = await s.groups();
  expect(made).toHaveLength(4);
  for (const g of made) expect(String(g.reason)).toContain("Grouping failed");
});

test("the run limit is the project's, never over the local cap of its role files", async () => {
  const s = await start();
  const limits: number[] = [];
  const run = async (_p: string, t: number) => {
    limits.push(t);
    return { text: "", failed: "no" };
  };
  await serveGroupers(s.c, run, undefined, undefined, () => 30);
  // The setting is 77 s; the cap of 30 s is shorter, so 30 s it is.
  expect(limits).toEqual([30, 30, 30]);
});

test("the prompt carries the issues as data and the answer's shape; the answer is parsed strictly", () => {
  const job = {
    project: "shop",
    project_id: "p",
    batch: "b",
    max_issues: 3,
    issues: [{ code: "r1", number: 7, title: "T", text: "Body" }],
  };
  const p = groupPrompt(job);
  expect(p).toContain("[r1] (issue #7) T\nBody");
  expect(p).toContain('{"groups"');
  expect(parseGroups("nothing")).toBe("the answer holds no JSON object");
  expect(parseGroups('{"groups": [{"requests": ["r1"]}]}')).toContain("is not");
  expect(parseGroups('x {"groups":[{"requests":["r1"],"reason":"alone"}]} y')).toEqual([
    { requests: ["r1"], reason: "alone" },
  ]);
});
