/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fix round that only amends the commit message, through `hmu runner`
// against a real server and git remote: the build goes to Review, the Ticket
// is returned for a fix, the fix agent amends only the message, and the Ticket
// is back in Review with a new candidate: the same tree, the new message.

import { expect, setDefaultTimeout, test } from "bun:test";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git, pass, results, shop, ticket } from "./runner-support.ts";

setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

test("a fix round that only amends the message puts a new candidate in Review", async () => {
  const h = await Harness.start();
  const body = [
    "if [ -f index.html ]; then",
    "  git -c user.name=Agent -c user.email=agent@example.org commit --quiet --amend \\",
    "    -m 'A better title' -m 'Ticket: site#1'",
    '  echo "message only" > "$HMU_RUN_REPORT"',
    "else",
    "  echo '<h1>web</h1>' > index.html",
    '  echo "built" > "$HMU_RUN_REPORT"',
    "fi",
  ].join("\n");
  const origin = await shop(h, agent(h.dir, "agent-msg", body), [["test", "-f", "index.html"]]);
  const [code] = await pass(h);
  expect(code).toBe(EXIT_OK);
  const first = await ticket(h);
  expect(first.state).toBe("review");
  const build = (first.runs as Json[])[0] as Json;

  await ok(h, ["-p", "shop", "ticket", "move", "site#1", "ready"]);
  const [code2, out] = await pass(h);
  expect(code2).toBe(EXIT_OK);
  expect(out).not.toContain("the agent changed nothing");

  const t = await ticket(h);
  expect(t.state).toBe("review");
  const runs = t.runs as Json[];
  expect(runs.length).toBe(2);
  const fix = runs.find((r) => r.id !== build.id) as Json;
  expect(fix.state).toBe("done");
  expect(fix.head_sha).not.toBe(build.head_sha);

  const refs = results(origin);
  const shaOf = (head: unknown) => String(head);
  expect(refs.map(([, sha]) => sha)).toContain(shaOf(fix.head_sha));
  const tree = (sha: unknown) => git(origin, ["show", "-s", "--format=%T", shaOf(sha)]);
  expect(tree(fix.head_sha)).toBe(tree(build.head_sha));
  expect(git(origin, ["show", "-s", "--format=%B", shaOf(fix.head_sha)])).toBe(
    "A better title\n\nTicket: site#1",
  );
}, 90_000);
