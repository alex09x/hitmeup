/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Runner builds and a Runner of another family reviews, returns for a
// fix and accepts (crates/hmu/tests/cli_review.rs).

import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, passAs, policyFor, results, shop, ticket } from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

async function device(h: Harness, name: string, family: string): Promise<void> {
  const k = JSON.parse(
    readFileSync(join(h.configDir(), "agents/shop", `${name}.json`), "utf8"),
  ) as Json;
  await ok(h, [
    "-p",
    "shop",
    "runner",
    "allow",
    name,
    "--device",
    String(k.device_id),
    "--family",
    family,
  ]);
}

async function step(h: Harness, addr: string, expected: string): Promise<Json> {
  const [status, out] = await passAs(h, addr);
  expect([status, out]).toEqual([EXIT_OK, out]);
  const t = await ticket(h);
  expect(t.state).toBe(expected);
  return t;
}

const verdict = (t: Json, n = 0) => ((t.runs as Json[])[n] as Json).verdict as Json;

test("a runner builds, and another family reviews, has it fixed and accepts", async () => {
  const h = await Harness.start();
  // Both agents leave a folder that cannot be removed, as a program that
  // outlives its agent does: the finished work still counts.
  const held =
    'mkdir "$TMPDIR/held" && : > "$TMPDIR/held/file" && chmod 500 "$TMPDIR/held" || exit 39';
  const build = agent(
    h.dir,
    "build",
    `${held}\nif test -f index.html; then printf '<h1>Page</h1>' > index.html; rm extra.txt; else printf '<p>Page</p>' > index.html; touch extra.txt; fi`,
  );
  try {
    const origin = await shop(h, build, [["test", "-f", "index.html"]]);
    await ok(h, [
      "-p",
      "shop",
      "ticket",
      "edit",
      "site#1",
      "-c",
      "The page has a heading.",
      "-c",
      "Only index.html is changed.",
    ]);
    await device(h, "builder", "build-family");
    policyFor(h, "builder", build);
    await ok(h, ["-p", "shop", "agent", "new", "reviewer", "--roles", "reviewer"]);
    await ok(h, ["agent", "enroll", "shop/reviewer"]);
    await ok(h, ["-p", "shop", "group", "add", "dev", "reviewer"]);
    await device(h, "reviewer", "review-family");
    const review = agent(
      h.dir,
      "review",
      `${held}
grep -q '"path":"index.html"' "$HMU_REVIEW_PATHS" || exit 34
grep -q '^diff --git a/index.html b/index.html' "$HMU_REVIEW_DIFF" || exit 35
if grep -q '"path":"extra.txt"' "$HMU_REVIEW_PATHS"; then
    grep -q '^diff --git a/extra.txt b/extra.txt' "$HMU_REVIEW_DIFF" || exit 36
printf '%s' '{"criteria":[{"id":"c1","outcome":"not_met","reason":"Add a heading"},{"id":"c2","outcome":"not_met","reason":"extra.txt also changed"}],"findings":[{"path":"index.html","line":1,"text":"The heading is missing","severity":"critical"}]}' > "$HMU_RUN_VERDICT"
else
    test "$(wc -l < "$HMU_REVIEW_PATHS")" -eq 1 || exit 37
    grep -q '^+<h1>' "$HMU_REVIEW_DIFF" || exit 38
    # A reviewer that cannot write beside its checkout: no file, the verdict is its last message.
    printf 'I could not write the verdict file.\\n%s\\n' '{"criteria":[{"id":"c1","outcome":"met"},{"id":"c2","outcome":"met"}]}'
fi`,
    );
    policyFor(h, "reviewer", review);
    for (const kind of ["repo", "profile"])
      await ok(h, ["--as", "shop/reviewer", "runner", "trust", kind, "web", "--yes"]);
    let t = await step(h, "shop/builder", "review");
    expect(t.waits ?? null).toBeNull();
    t = await step(h, "shop/reviewer", "ready");
    expect(t.fix_round).toBe(1);
    expect(((verdict(t).criteria as Json[])[1] as Json).outcome).toBe("not_met");
    expect(((verdict(t).findings as Json[])[0] as Json).path).toBe("index.html");
    await step(h, "shop/builder", "review");
    t = await step(h, "shop/reviewer", "accepted");
    expect(((verdict(t).criteria as Json[])[1] as Json).outcome).toBe("met");
    expect(t.accepted_candidate).toBe(((t.runs as Json[])[1] as Json).id);
    expect((t.runs as Json[]).length).toBe(4);
    // Only build and fix publish refs.
    expect(results(origin).length).toBe(2);
  } finally {
    Bun.spawnSync(["chmod", "-R", "u+w", h.dir]);
  }
});
