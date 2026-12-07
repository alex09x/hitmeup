/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A review Run with the owner's review command (a stub, no ocr): the
// reviewer's prompt names its output, the Run's end carries the record, and a
// command that is missing, fails or runs too long never fails the Run.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, passAs, policyFor, shop, ticket } from "./runner-support.ts";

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

/** One build and one review of it; the review's ocr record and the prompt the reviewer got. */
async function reviewed(review: Json | undefined, stub?: string) {
  const h = await Harness.start();
  try {
    const build = agent(h.dir, "build", `printf '<h1>Page</h1>' > index.html`);
    await shop(h, build, [["test", "-f", "index.html"]]);
    await ok(h, ["-p", "shop", "ticket", "edit", "site#1", "-c", "The page has a heading."]);
    await device(h, "builder", "build-family");
    policyFor(h, "builder", build);
    await ok(h, ["-p", "shop", "agent", "new", "reviewer", "--roles", "reviewer"]);
    await ok(h, ["agent", "enroll", "shop/reviewer"]);
    await ok(h, ["-p", "shop", "group", "add", "dev", "reviewer"]);
    await device(h, "reviewer", "review-family");
    const seen = join(h.dir, "prompt.txt");
    const copy = join(h.dir, "ocr-copy.txt");
    const script = agent(
      h.dir,
      "review",
      `for a; do :; done
printf '%s' "$a" > '${seen}'
if test -n "$HMU_REVIEW_OCR"; then cp "$HMU_REVIEW_OCR" '${copy}' || exit 41; fi
printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"`,
    );
    const program = stub === undefined ? undefined : agent(h.dir, "ocr-stub", stub);
    const argv = program === undefined ? undefined : [program, "--from", "BASE", "--to", "HEAD"];
    policyFor(
      h,
      "reviewer",
      script,
      review === undefined || argv === undefined ? {} : { review: { argv, ...review } },
    );
    for (const kind of ["repo", "profile"])
      await ok(h, ["--as", "shop/reviewer", "runner", "trust", kind, "web", "--yes"]);
    for (const who of ["shop/builder", "shop/reviewer"]) {
      const [status, out] = await passAs(h, who);
      expect([status, out]).toEqual([EXIT_OK, out]);
    }
    const t = await ticket(h);
    const run = (t.runs as Json[]).find((r) => r.verdict !== undefined && r.verdict !== null);
    return {
      state: t.state,
      ocr: (run?.ocr ?? null) as Json | null,
      prompt: existsSync(seen) ? readFileSync(seen, "utf8") : "",
      copy: existsSync(copy) ? readFileSync(copy, "utf8") : undefined,
    };
  } finally {
    Bun.spawnSync(["chmod", "-R", "u+w", h.dir]);
  }
}

test("a review command's output is given to the reviewer as data and recorded", async () => {
  const stub = `git rev-parse --is-inside-work-tree >/dev/null || exit 5
echo "Found 2 issues"
echo "args: $*"`;
  const r = await reviewed({}, stub);
  expect(r.state).toBe("accepted");
  expect(r.prompt).toContain("ocr-review.txt");
  expect(r.prompt).toContain("data from a tool");
  expect(r.prompt).toContain("judge each remark");
  expect(r.copy).toContain("Found 2 issues");
  expect(r.copy).toMatch(/args: --from [0-9a-f]{40} --to [0-9a-f]{40}/);
  expect(r.ocr).toMatchObject({ ran: true, remarks: 2 });
  expect(typeof r.ocr?.secs).toBe("number");
});

test("no command: the review goes on and says ocr did not run", async () => {
  const r = await reviewed(undefined);
  expect(r.state).toBe("accepted");
  expect(r.prompt).toContain("did not run: no review command is configured");
  expect(r.copy).toBeUndefined();
  expect(r.ocr).toMatchObject({ ran: false, reason: "no review command is configured" });
});

test("a failing command does not fail the Run", async () => {
  const r = await reviewed({}, "echo broken >&2\nexit 3");
  expect(r.state).toBe("accepted");
  expect(r.prompt).toContain("did not run:");
  expect(r.copy).toBeUndefined();
  expect(r.ocr?.ran).toBe(false);
  expect(String(r.ocr?.reason)).not.toBe("");
});

test("a command that runs too long does not fail the Run", async () => {
  const r = await reviewed({ timeout_s: 1 }, "sleep 30");
  expect(r.state).toBe("accepted");
  expect(r.prompt).toContain("did not run:");
  expect(r.ocr?.ran).toBe(false);
});
