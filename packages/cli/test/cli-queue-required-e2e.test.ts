/*
 * hitmeup — Queue required-check regressions
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { EXIT_OK } from "../src/index.ts";
import type { FakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { projectId } from "./messaging-support.ts";
import { batchStand, checked, until } from "./queue-batch-e2e-support.ts";
import { accepted, GREEN, g, info, queue, RED, setLanding } from "./queue-green-support.ts";

setDefaultTimeout(120_000);

async function fixture(mode: "single" | "batch" | "direct") {
  const h = await Harness.start();
  const { fake } = mode === "batch" ? await batchStand(h, { n: 2 }) : await accepted(h);
  if (mode === "direct") await setLanding(h, "direct");
  fake.setRules("main", null);
  fake.hooks.runs = () => [...GREEN];
  const main = () => g(h, fake.remote, "rev-parse", "main");
  return { h, fake, main, base: main() };
}

function basePushes(fake: FakeGithub, reject = "") {
  const log = join(fake.remote, "base-attempts");
  const hook = `#!/bin/sh
while read -r old next ref; do
  [ "$ref" = refs/heads/main ] || continue
  printf '%s\\n' "$next" >> base-attempts
  ${reject}
done
exit 0
`;
  writeFileSync(join(fake.remote, "hooks", "pre-receive"), hook, { mode: 0o755 });
  return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
}

function refusals(h: Harness): number[] {
  const project = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const db = new Database(project.path, { readonly: true });
  try {
    return db
      .query<{ refusals: number }, []>("SELECT refusals FROM work_queue ORDER BY id")
      .all()
      .map((row) => row.refusals);
  } finally {
    db.close();
  }
}

const rules = (fake: FakeGithub) =>
  fake.setRuleset("main", { contexts: ["ci"], requirePullRequest: false });
const bound = { HMU_QUEUE_CHECK_WAIT_MS: "15000" };

function checkReads(fake: FakeGithub): number {
  return fake.log.filter((l) => l.includes("/check-runs")).length;
}

function landingSha(fake: FakeGithub): string {
  const [head] = checked(fake);
  if (head === undefined) throw new Error("No landing SHA was checked");
  return head;
}

for (const mode of ["single", "batch", "direct"] as const) {
  test(`${mode}: green visible checks and ci on the base do not satisfy ci on the landing commit`, async () => {
    const { h, fake, main, base } = await fixture(mode);
    try {
      rules(fake);
      fake.setStatuses(base, [{ context: "ci", state: "success" }]);
      const attempts = basePushes(fake);
      const run = queue(h, fake, bound);
      await until(
        "a second check poll or a premature push",
        () => checkReads(fake) >= 2 || attempts().length > 0,
      );
      expect(attempts()).toEqual([]);
      expect(main()).toBe(base);
      const head = landingSha(fake);
      expect(head).not.toBe(base);
      fake.setStatuses(head, [{ context: "ci", state: "success" }]);
      expect((await run)[0]).toBe(EXIT_OK);
      expect(attempts()).toEqual([head]);
      expect(main()).toBe(head);
      if (mode === "direct") expect(fake.pulls).toEqual([]);
    } finally {
      fake.stop();
    }
  });
}

for (const mode of ["single", "batch"] as const) {
  test(`${mode}: a required-check rejection waits and retries the push without a refusal`, async () => {
    const { h, fake, main, base } = await fixture(mode);
    try {
      // The rules response has not caught up. Only the push knows ci is required.
      const reason =
        mode === "batch"
          ? "2 of 2 required status checks are expected."
          : 'Required status check "ci" is expected.';
      const attempts = basePushes(
        fake,
        `if [ ! -f ci-indexed ]; then
    echo 'error: GH013: Repository rule violations found for refs/heads/main.' >&2
    echo '- ${reason}' >&2
    exit 1
  fi`,
      );
      const run = queue(h, fake, bound);
      await until(
        "check polls after the rejected base push",
        () =>
          fake.log.filter((l) => l.includes("/rules/branches/main")).length >= 3 ||
          refusals(h).some((n) => n > 0),
      );
      const head = landingSha(fake);
      expect(attempts()).toEqual([head]);
      expect(main()).toBe(base);
      expect(refusals(h)).toEqual(mode === "batch" ? [0, 0] : [0]);
      writeFileSync(join(fake.remote, "ci-indexed"), "");
      fake.setStatuses(head, [{ context: "ci", state: "success" }]);
      if (mode === "batch")
        fake.setRuleset("main", { contexts: ["ci", "lint"], requirePullRequest: false });
      const [status, said] = await run;
      expect(status).toBe(EXIT_OK);
      expect(said).toContain(
        mode === "batch" ? "GitHub expects required checks" : "GitHub expects ci",
      );
      expect(attempts()).toEqual([head, head]);
      expect(main()).toBe(head);
      expect(refusals(h)).toEqual(mode === "batch" ? [0, 0] : [0]);
    } finally {
      fake.stop();
    }
  });
}

for (const source of ["branch rules", "push rejection"]) {
  test(`a required check from the ${source} missing at the deadline goes to a person`, async () => {
    const { h, fake, main, base } = await fixture("single");
    try {
      const fromRules = source === "branch rules";
      if (fromRules) rules(fake);
      const attempts = basePushes(
        fake,
        `echo 'error: Required status check "ci" is expected.' >&2
  exit 1`,
      );
      expect((await queue(h, fake, { HMU_QUEUE_CHECK_WAIT_MS: "300" }))[0]).toBe(EXIT_OK);
      const head = landingSha(fake);
      expect(await info(h, "site#1")).toMatchObject({
        state: "review",
        waits: "person",
        note: `Timed out waiting for GitHub checks on ${head.slice(0, 12)}: ci`,
      });
      expect(main()).toBe(base);
      expect(attempts()).toEqual(fromRules ? [] : [head]);
      expect(refusals(h)).toEqual([0]);
    } finally {
      fake.stop();
    }
  });
}

test("ordinary CI can finish after the required-check wait limit", async () => {
  const { h, fake, main } = await fixture("single");
  try {
    const attempts = basePushes(fake);
    let polls = 0;
    fake.hooks.runs = () =>
      ++polls < 3 ? [{ name: "build", status: "in_progress", conclusion: null }] : [...GREEN];
    expect(
      (await queue(h, fake, { HMU_QUEUE_CHECK_WAIT_MS: "10", HMU_QUEUE_POLL_MS: "100" }))[0],
    ).toBe(EXIT_OK);
    expect(polls).toBeGreaterThanOrEqual(3);
    const head = landingSha(fake);
    expect(attempts()).toEqual([head]);
    expect(main()).toBe(head);
  } finally {
    fake.stop();
  }
});

test("a timed-out required check on a batch prefix stops bisection", async () => {
  const h = await Harness.start();
  const { fake, base } = await batchStand(h);
  try {
    fake.setRules("main", null);
    fake.setRuleset("main", { contexts: ["lint"], requirePullRequest: false });
    fake.hooks.runs = (sha) => {
      const size = g(h, fake.remote, "rev-list", "--count", `${base}..${sha}`);
      if (size === "4") return [...RED];
      if (size === "2") return [GREEN[0]];
      return [...GREEN];
    };
    const attempts = basePushes(fake);
    expect((await queue(h, fake, { HMU_QUEUE_CHECK_WAIT_MS: "300" }))[0]).toBe(EXIT_OK);
    const shas = checked(fake);
    expect(shas.map((sha) => g(h, fake.remote, "rev-list", "--count", `${base}..${sha}`))).toEqual([
      "4",
      "2",
    ]);
    expect(await info(h, "site#2")).toMatchObject({
      state: "review",
      waits: "person",
      note: `Timed out waiting for GitHub checks on ${shas[1]?.slice(0, 12)}: lint`,
    });
    for (const ticket of ["site#1", "site#3", "site#4"])
      expect(await info(h, ticket)).toMatchObject({ state: "queue" });
    expect(attempts()).toEqual([]);
    expect(g(h, fake.remote, "rev-parse", "main")).toBe(base);
    expect(refusals(h)).toEqual([0, 0, 0, 0]);
  } finally {
    fake.stop();
  }
});

test("an unavailable rules endpoint blocks the update even with green checks", async () => {
  const { h, fake, main, base } = await fixture("single");
  try {
    const attempts = basePushes(fake);
    fake.hooks.rules = () => Response.json({ message: "Not Found" }, { status: 404 });
    const [status] = await queue(h, fake, bound);
    expect(status).not.toBe(EXIT_OK);
    expect(attempts()).toEqual([]);
    expect(main()).toBe(base);
    expect(refusals(h)).toEqual([0]);
    delete fake.hooks.rules;
    expect((await queue(h, fake, bound))[0]).toBe(EXIT_OK);
    expect(attempts()).toEqual([main()]);
    expect(main()).not.toBe(base);
  } finally {
    fake.stop();
  }
});
