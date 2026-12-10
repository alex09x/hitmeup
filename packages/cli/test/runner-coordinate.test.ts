/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The coordinator's prompt carries the question, the Ticket, the Request and
// the whole thread as data, and names the reply file; the reply is read from
// the Run folder and an empty one is refused. The end it records names each
// knowledge-base entry of the project's rules that is missing, and why.

import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RULES_KEY_MAX, RULES_KEYS_MAX, RULES_MISSING_MAX } from "@hitmeup/proto";
import { coordinatePrompt, FAILED_CHARS, jobEnd, readReply } from "../src/runner-coordinate.ts";
import { resolveRules } from "../src/runner-rules-source.ts";

const h = {
  job: { link: "L", ask: "A", message: "M", fence: 1 },
  question: { text: "1. Which API version?", author: "planner", author_project: "shopb" },
  ticket: { name: "site#1", title: "Need an API", text: "Add /v1/x", criteria: [{ id: "c1" }] },
  request: { code: "site", title: "The site", text: "Build the site", spec: "Goal: a site" },
  thread: [
    { position: 1, author: "Alex", author_project: "shop", text: "Need an API" },
    { position: 2, author: "planner", author_project: "shopb", text: "1. Which API version?" },
  ],
};

test("the prompt has the question, the Ticket, the Request and the whole thread", () => {
  const p = coordinatePrompt(h, "/tmp/x/reply.txt");
  expect(p).toContain("/tmp/x/reply.txt");
  expect(p).toContain("From planner (shopb):\n1. Which API version?");
  expect(p).toContain("site#1: Need an API");
  expect(p).toContain("site: The site\nBuild the site");
  expect(p).toContain("Spec:\nGoal: a site");
  expect(p).toContain("1. Alex (shop): Need an API\n2. planner (shopb): 1. Which API version?");
});

test("the reply is read from the folder; an empty one is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "coord-"));
  writeFileSync(join(dir, "reply.txt"), "  v2, drop the old route.\n");
  expect(readReply(dir)).toBe("v2, drop the old route.");
  writeFileSync(join(dir, "reply.txt"), "\n");
  expect(() => readReply(dir)).toThrow("empty reply");
});

/** A fake kb with `body`, called with the key last. */
function kb(dir: string, name: string, body: string): string[] {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\nfor last; do :; done\n${body}\n`);
  chmodSync(file, 0o755);
  return [file, "get"];
}

test("the recorded end names each missing entry and why: a reply and a failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coord-kb-"));
  const some = kb(
    dir,
    "some",
    'if [ "$last" = gone ]; then echo "entry gone does not exist" >&2; exit 1; fi; echo "Method of $last."',
  );
  const rules = { rules: { text: "Answer in English.", keys: ["release-runbook", "gone"] } };
  const ruled = await resolveRules({ rules_command: some }, { ...h, ...rules });
  const replied = jobEnd(ruled, { reply: "v2, drop the old route." });
  expect("reply" in replied && replied.reply).toMatch(/- gone: .*entry gone does not exist/);
  expect("reply" in replied && replied.reply).not.toContain("release-runbook");
  expect("reply" in replied && replied.reply.endsWith("v2, drop the old route.")).toBe(true);
  expect(replied.rules_missing).toMatch(/- gone: .*entry gone does not exist/);
  // kb fails for every entry: the field names each, whatever the failure text keeps.
  const broken = await resolveRules(
    { rules_command: kb(dir, "broken", "echo kb get is down >&2; exit 3") },
    { ...h, ...rules },
  );
  const failed = jobEnd(broken, { failed: "The Coordinator did not leave a reply." });
  const why = "failed" in failed ? failed.failed : "";
  expect([...why].length).toBeLessThanOrEqual(FAILED_CHARS);
  expect(why).toBe("The Coordinator did not leave a reply.");
  expect(failed.rules_missing).toContain("- release-runbook: ");
  expect(failed.rules_missing).toContain("- gone: ");
  expect(failed.rules_missing).toContain("kb get is down");
  // No rules, or none missing: the end is as it was.
  expect(jobEnd(h, { reply: "ok" })).toEqual({ reply: "ok" });
  expect(jobEnd(undefined, { failed: "no" })).toEqual({ failed: "no" });
});

test("32 missing keys of 128 characters each: the end's field lists every key with a reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coord-many-"));
  const keys = Array.from({ length: RULES_KEYS_MAX }, (_, i) =>
    `long-${String(i).padStart(2, "0")}-`.padEnd(RULES_KEY_MAX, "a"),
  );
  const broken = await resolveRules(
    { rules_command: kb(dir, "long", 'head -c 3000 /dev/zero | tr "\\0" y >&2; exit 1') },
    { ...h, rules: { text: "Answer in English.", keys } },
  );
  for (const end of [
    jobEnd(broken, { reply: "v2." }),
    jobEnd(broken, { failed: "The Coordinator did not leave a reply." }),
  ]) {
    const note = end.rules_missing ?? "";
    expect([...note].length).toBeLessThanOrEqual(RULES_MISSING_MAX);
    for (const k of keys) expect(note).toMatch(new RegExp(`- ${k}: \\S+`));
  }
}, 60_000);
