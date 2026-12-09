/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// 'Fixes #N', end to end (no Rust counterpart): every Ticket of a Request made
// from a GitHub issue lands with that line once in the commit body, after the
// Ticket line, so GitHub closes the issue when the base branch gets it. (The
// absence of the line for a Request that is not from an issue, and the PR
// landing mode, are covered by cli-queue-green-e2e.test.ts.)

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { FakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { handIn, landed, ofIssue, open, S, show, stand, unattended } from "./issues-e2e-support.ts";

setDefaultTimeout(120_000);

let fake: FakeGithub | undefined;
afterEach(() => fake?.stop());

test("only the final Ticket closes a trusted issue", async () => {
  const h = await Harness.start();
  const s = await stand(h, { issues_intake: true, issues_auto: true }, { tickets: 2 });
  fake = s.fake;
  // The issue is number 3: the number in the line is the issue's, not a counter of ours.
  open(fake, "filler one", "bob");
  open(fake, "filler two", "bob");
  fake.closeIssue(1);
  fake.closeIssue(2);
  open(fake, "The page fails to open", "acme");
  await handIn(h, fake, "#dev");
  const r = await ofIssue(h, 3);
  const code = String(r?.code);
  await unattended(h, 2);
  expect((await show(h, code)).state).toBe("done");
  const [second, first] = landed(h, s.origin, 2);
  for (const [m, n] of [
    [first, 1],
    [second, 2],
  ] as const) {
    const trailer = n === 2 ? "Fixes" : "Refs";
    expect(m).toMatch(new RegExp(`\\n\\nTicket: ${code}#${n}\\n${trailer} #3$`));
    expect(m?.match(/(?:Fixes|Refs) #3/g)).toHaveLength(1);
    expect(m).not.toMatch(/Co-Authored-By|Generated with/i);
  }
});

test("an external issue approved by a person lands with 'Fixes #N' too", async () => {
  const h = await Harness.start();
  const s = await stand(h, { issues_intake: true }, { tickets: 1 });
  fake = s.fake;
  open(fake, "A stranger's report", "mallory", "It fails.");
  await handIn(h, fake, "#dev");
  const code = String((await ofIssue(h, 1))?.code);
  await ok(h, [...S, "request", "approve", code]);
  // No automatic path here: a person approves the issue and moves the Request on.
  const inbox = await show(h, code);
  await ok(h, [...S, "request", "move", code, "shaping", "--if-rev", String(inbox.rev)]);
  await ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  const draft = await show(h, code);
  await ok(h, [...S, "request", "move", code, "building", "--if-rev", String(draft.rev)]);
  await ok(h, ["--as", "shop/builder", "runner", "--once"]);
  await ok(h, ["--as", "shop/reviewer", "runner", "--once"]);
  const q = await h.run(["--as", "shop/lander", "queue", "--once"], {
    ...h.vars,
    HMU_WORKER_ANY_OS: "1",
  });
  expect(q).toBe(0);
  h.out.take();
  const done = JSON.parse(await ok(h, [...S, "--json", "ticket", "show", `${code}#1`])) as {
    state: string;
  };
  expect(done.state).toBe("done");
  const [m] = landed(h, s.origin, 1);
  expect(m).toMatch(new RegExp(`\\n\\nTicket: ${code}#1\\nFixes #1$`));
});
