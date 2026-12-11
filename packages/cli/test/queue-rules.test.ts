/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The live Queue path with the project's rules: `prepareRuled` fetches the
// knowledge-base entries with a fake `kb` (from the Queue policy's `rules_command`) and
// logs each missing one with its reason, and carries every missing key with a
// reason in the outcome. The checks are commands: no check gets HMU_RULES, no
// rules file is written, and a project with rules lands on the Runner's own
// checks of the very commit as a project without rules does.

import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RULES_KEY_MAX, RULES_KEYS_MAX, RULES_MISSING_MAX, work } from "@hitmeup/proto";
import { prepareRuled } from "../src/queue-job.ts";
import { forChecks, parseQueuePolicy } from "../src/queue-policy.ts";
import { queueRules, queueRulesFor } from "../src/queue-rules.ts";
import { FILE } from "../src/route-config.ts";
import type { Done } from "../src/runner-exec.ts";
import { Git } from "../src/runner-git.ts";
import { stateDir } from "../src/worker-state.ts";

const dir = mkdtempSync(join(tmpdir(), "hmu-queue-rules-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const owner = { name: "Alex", email: "alex@example.com" };

const kb = join(dir, "kb");
writeFileSync(
  kb,
  '#!/bin/sh\n[ "$1" = get ] && [ "$#" -eq 2 ] || exit 2\nlast=$2\ncase "$last" in long-*) head -c 3000 /dev/zero | tr "\\\\0" y >&2; exit 1;; esac\nif [ "$last" = gone ]; then echo "entry gone does not exist" >&2; exit 1; fi\necho "Method of $last: tag, then publish."\n',
);
chmodSync(kb, 0o755);

/** The one check: it shows what HMU_RULES names, or says there is none. */
const CHECK = [
  "sh",
  "-c",
  'if [ -n "$HMU_RULES" ]; then echo "rules file $HMU_RULES"; else echo "no rules file"; fi',
];

/**
 * A repository whose candidate meets a base that moved, and the Queue entry
 * that lands it. With `fastForward` the base did not move, and the Runner's
 * own passed checks of the very commit are offered.
 */
async function landing(
  name: string,
  rules: Record<string, unknown> | undefined,
  fastForward = false,
) {
  const d = join(dir, name);
  mkdirSync(d);
  const g = new Git(["PATH", "HOME"], owner);
  const plain = async (cwd: string, list: string[]) =>
    Git.said(await g.run(cwd, undefined, list), list);
  const seed = join(d, "seed");
  mkdirSync(seed);
  const commit = async (files: Record<string, string>, m: string[]) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(seed, file), text);
    await plain(seed, ["add", "--all"]);
    await plain(seed, ["commit", "--quiet", ...m]);
  };
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  await commit({ "NOTES.md": "x\n" }, ["-m", "first"]);
  const url = join(d, "origin.git");
  await plain(d, ["clone", "--quiet", "--bare", "--", seed, url]);
  const base = await plain(seed, ["rev-parse", "HEAD"]);
  await plain(seed, ["checkout", "--quiet", "-b", "cand"]);
  await commit({ "page.html": "<h1>page</h1>\n" }, ["-m", "The page", "-m", "Ticket: web#1"]);
  const head = await plain(seed, ["rev-parse", "HEAD"]);
  await plain(seed, ["push", "--quiet", "--", url, "HEAD:refs/heads/hmu/web-1/r1"]);
  await plain(seed, ["checkout", "--quiet", "main"]);
  if (!fastForward) {
    await commit({ "OTHER.md": "lead\n" }, ["-m", "Lead"]);
    await plain(seed, ["push", "--quiet", "--", url, "main:refs/heads/main"]);
  }
  const checked = { run: "R1", head, base, profile_rev: 1, checks: [{ argv: CHECK, exit: 0 }] };
  const policy = parseQueuePolicy(
    "lander.json",
    JSON.stringify({
      agent_id: "A9",
      repo: "web",
      url,
      base: "main",
      profiles: { web: { rev: 1, sha256: work.profileDigest("web", 1, "web", [CHECK], 60) } },
      git_env: ["PATH", "HOME"],
      rules_command: [kb, "get"],
    }),
    "A9",
  );
  const q: Record<string, unknown> = {
    id: 7,
    fence: 3,
    name: "web#1",
    title: "The page",
    ticket_id: "01HZTICKET0000000000000000",
    phase: "checking",
    author: owner,
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks: [CHECK], timeout_s: 60 },
    source: {
      base,
      head,
      ref: "refs/heads/hmu/web-1/r1",
      conflicts: [],
      ...(fastForward ? { checked } : {}),
    },
    ...(rules === undefined ? {} : { rules }),
  };
  const said: string[] = [];
  const state = join(d, "state");
  const body = await prepareRuled(
    state,
    forChecks(policy),
    "shop/lander",
    q,
    new Promise<string>(() => {}),
    (t) => said.push(t),
    join(dir, "no-config"),
  );
  const checks = body.checks as { exit: number; tail: string }[];
  return { body, tail: checks[0]?.tail ?? "", exit: checks[0]?.exit, said: said.join("\n") };
}

test("no check of a landing gets HMU_RULES, with rules or without", async () => {
  const rules = {
    revision: 3,
    text: "Build with bun. Done means the full suite is green.",
    keys: ["release-runbook", "gone"],
  };
  const r = await landing("ruled", rules);
  expect(r.body.action).toBe("intent");
  expect(r.exit).toBe(0);
  // c3: the check sees no rules file, though the project has rules.
  expect(r.tail).toContain("no rules file");
  expect(r.tail).not.toContain("rules file /");
  expect(r.tail).not.toContain("project's rules");
  // The Runner's log names the missing entry and why.
  expect(r.said).toMatch(/- gone: .*entry gone does not exist/);
  // So does the outcome the server records, whatever the checks printed.
  expect(String(r.body.rules_missing)).toMatch(/- gone: .*entry gone does not exist/);
  expect(String(r.body.rules_missing)).not.toContain("release-runbook");
}, 30_000);

test("without rules the Queue's checks get no rules file and kb is not asked", async () => {
  const r = await landing("plain", undefined);
  expect(r.body.action).toBe("intent");
  expect(r.tail).toContain("no rules file");
  expect(r.said).toBe("");
  expect("rules_missing" in r.body).toBe(false);
}, 30_000);

test("a project with rules lands on the Runner's own checks without running them again", async () => {
  const rules = { text: "Build with bun.", keys: ["release-runbook", "gone"] };
  const r = await landing("ff-ruled", rules, true);
  expect(r.body.action).toBe("intent");
  // c2: the Runner's checks stand, as for a project without rules; none ran here.
  expect(r.body.checked_by).toBe("R1");
  expect(r.body.checks).toEqual([{ argv: CHECK, exit: 0 }]);
  // The missing entry still goes with the outcome.
  expect(String(r.body.rules_missing)).toMatch(/- gone: .*entry gone does not exist/);
}, 30_000);

test("32 missing keys of 128 characters each: every key stays with a reason", async () => {
  const keys = Array.from({ length: RULES_KEYS_MAX }, (_, i) =>
    `long-${String(i).padStart(2, "0")}-`.padEnd(RULES_KEY_MAX, "a"),
  );
  const r = await landing("many", { text: "Build with bun.", keys });
  const note = String(r.body.rules_missing);
  expect([...note].length).toBeLessThanOrEqual(RULES_MISSING_MAX);
  for (const k of keys) expect(note).toMatch(new RegExp(`- ${k}: \\S+`));
}, 60_000);

test("a fast-forward without rules still lands on the Runner's own checks", async () => {
  const r = await landing("ff-plain", undefined, true);
  expect(r.body.action).toBe("intent");
  expect(r.body.checked_by).toBe("R1");
  expect("rules_missing" in r.body).toBe(false);
}, 30_000);

test("a Queue policy without a command reports the named entry missing", async () => {
  const policy = parseQueuePolicy(
    "queue.json",
    JSON.stringify({
      agent_id: "A",
      repo: "widget",
      url: "https://example.com/widget.git",
      base: "main",
      profiles: {},
    }),
    "A",
  );
  const q = await queueRules(
    forChecks(policy),
    { rules: { text: "", keys: ["release-runbook"] } },
    {
      run: () => {
        throw new Error("unexpected rules source process");
      },
    },
  );
  expect(q.missing).toContain("release-runbook: no rules source command is set on this machine");
});

/** A temp config dir whose routing file holds `routing`. */
function configWith(name: string, routing: Record<string, unknown>): string {
  const config = join(dir, name);
  mkdirSync(stateDir(config), { recursive: true });
  writeFileSync(join(stateDir(config), FILE), JSON.stringify(routing));
  return config;
}

/** A fake run function: records each argv and prints the key. */
function fakeRun() {
  const argvs: string[][] = [];
  const run = async (argv: string[]) => {
    argvs.push(argv);
    return { ok: () => true, why: () => "", out: `text of ${argv.at(-1)}` } as unknown as Done;
  };
  return { argvs, run };
}

const withKey = { rules: { text: "", keys: ["release-runbook"] } };

test("c1: a policy without a command takes the routing command", async () => {
  const config = configWith("route-only", { rules_command: ["routed-kb", "get"] });
  const f = fakeRun();
  const q = await queueRulesFor({}, config, withKey, { run: f.run });
  expect(f.argvs).toEqual([["routed-kb", "get", "release-runbook"]]);
  expect(q.missing).toBeUndefined();
});

test("c2: a policy command wins over a different routing command", async () => {
  const config = configWith("route-both", { rules_command: ["routed-kb", "get"] });
  const f = fakeRun();
  await queueRulesFor({ rules_command: ["policy-kb", "get"] }, config, withKey, { run: f.run });
  expect(f.argvs).toEqual([["policy-kb", "get", "release-runbook"]]);
});

test("c3: with neither set, the entry is missing for lack of a command", async () => {
  const config = configWith("route-none", {});
  const f = fakeRun();
  const q = await queueRulesFor({}, config, withKey, { run: f.run });
  expect(f.argvs).toEqual([]);
  expect(q.missing).toContain("no rules source command is set on this machine");
});
