/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build whose result conflicts with a base that moved on in the same file,
// through `hmu runner` against a real server and git remote: the agent is
// started again in the same Run with the conflict, and the Run ends with a
// result that merges with the base. No second build Run is made. An agent that
// leaves the markers fails the Run with the old error.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { sentence } from "../src/runner-build-merge.ts";
import { Harness } from "./harness.ts";
import { agent, git, pass, results, shop, ticket } from "./runner-support.ts";

setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

/**
 * The agent: the first start changes README.md and, in the same moment, the base
 * gets a commit in that file; the second start (it finds the conflict beside its
 * folder) resolves with `second`. Every start is counted.
 */
function conflicting(h: Harness, second: string): string {
  const origin = join(h.dir, "origin.git");
  const starts = join(h.dir, "starts");
  const body = [
    `echo start >> '${starts}'`,
    "if [ -f ../conflicted-paths.txt ]; then",
    second,
    '  echo "resolved" > "$HMU_RUN_REPORT"',
    "else",
    "  printf '# web\\nagent line\\n' > README.md",
    '  echo "built" > "$HMU_RUN_REPORT"',
    `  moved="$(mktemp -d)"`,
    `  g() { git -c user.name=t -c user.email=t@t.invalid "$@"; }`,
    `  g clone --quiet '${origin}' "$moved/c" && cd "$moved/c"`,
    "  printf '# web\\nbase line\\n' > README.md",
    "  g commit --quiet -am 'the base moves on' && g push --quiet origin HEAD:main",
    "fi",
  ].join("\n");
  return agent(h.dir, "agent-conflict", body);
}

const count = (h: Harness) =>
  existsSync(join(h.dir, "starts"))
    ? readFileSync(join(h.dir, "starts"), "utf8").trim().split("\n").length
    : 0;

test("a result that conflicts with a moved base is resolved in the same Run", async () => {
  const h = await Harness.start();
  const merge = "  printf '# web\\nbase line\\nagent line\\n' > README.md";
  const origin = await shop(h, conflicting(h, merge), [["test", "-f", "README.md"]]);
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).not.toContain("failed (");

  // The agent ran twice in one Run; the server saw one build Run.
  expect(count(h)).toBe(2);
  const t = await ticket(h);
  expect(t.state).toBe("review");
  const runs = t.runs as Json[];
  expect(runs.length).toBe(1);
  const run = runs[0] as Json;
  expect(run.state).toBe("done");
  expect(String(run.report)).toContain("The base moved on");
  expect(String(run.report)).toContain("README.md");
  expect(String(run.report)).toContain("resolved in this Run");

  // The handed-in result sits on the base as it is now and keeps both lines.
  const refs = results(origin);
  expect(refs.length).toBe(1);
  const head = String(run.head_sha);
  const base = git(origin, ["rev-parse", "main"]);
  expect(base).not.toBe(git(origin, ["rev-parse", `${base}~1`]));
  expect(git(origin, ["rev-list", "--parents", "-n", "1", head]).split(" ")).toContain(base);
  expect(git(origin, ["show", `${head}:README.md`])).toBe("# web\nbase line\nagent line");
});

test("an agent that leaves the conflict markers fails the Run with the old error", async () => {
  const h = await Harness.start();
  const origin = await shop(h, conflicting(h, "  true"), [["test", "-f", "README.md"]]);
  const [, out] = await pass(h);
  expect(out).toContain("does not merge with the base branch");
  expect(count(h)).toBe(2);
  const t = await ticket(h);
  expect(t.state).toBe("ready");
  expect(results(origin).length).toBe(0);
});

test("the report sentence names every conflicted path that the report can hold", () => {
  const paths = Array.from({ length: 150 }, (_, i) => `packages/some/deep/dir/file-${i}.ts`);
  const text = sentence({ paths } as never, "resolved in this Run");
  for (const p of paths) expect(text).toContain(p);
  expect(text).not.toMatch(/more/);
});

test("a long path list is written compactly with every path kept, outcome first", () => {
  const paths = Array.from({ length: 300 }, (_, i) => `packages/some/deep/dir/file-${i}.ts`);
  const text = sentence({ paths } as never, "not resolved");
  expect(text.length).toBeLessThan(8000);
  expect(text.indexOf("not resolved")).toBeLessThan(text.indexOf("file-0.ts"));
  for (let i = 0; i < 300; i++) expect(text).toMatch(new RegExp(`[{,]file-${i}\\.ts[,}]`));
  expect(text).not.toMatch(/more/);
  expect(sentence({ paths: ["a.ts", "b.ts"] } as never, "resolved in this Run")).toContain(
    "a.ts, b.ts.",
  );
});
