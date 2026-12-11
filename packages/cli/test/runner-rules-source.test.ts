/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The named rules entries are fetched by the machine's command, with a
// fake `kb` here: found, missing, absent, failing, slow, too loud.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allow, parseRunnerConfig } from "../src/runner-config.ts";
import { Done } from "../src/runner-exec.ts";
import { resolveRules, resolveRulesFor } from "../src/runner-rules-source.ts";
import { stateDir } from "../src/worker-state.ts";

const dir = mkdtempSync(join(tmpdir(), "hmu-kb-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fake kb: a script that is called with the key last; `calls` lists the keys it got. */
const calls = join(dir, "calls");
function fake(name: string, body: string): string[] {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\necho "$@" >> ${calls}\n${body}\n`);
  chmodSync(file, 0o755);
  return [file, "get"];
}

const handoff = (keys: string[]) => ({
  run: { id: "R1", purpose: "build" },
  rules: { revision: 2, text: "build with bun", keys },
});
const entriesOf = (h: Record<string, unknown>) =>
  (h.rules as { entries: Record<string, string>[] }).entries;

describe("the config field", () => {
  const parse = (extra: Record<string, unknown>) =>
    parseRunnerConfig("p", JSON.stringify({ agent_id: "A", ...extra }), "A", false);

  test("a policy without a command loads and marks every key missing without spawning", async () => {
    const cfg = parse({});
    expect(cfg.rules_command).toBeUndefined();
    const h = await resolveRules(cfg, handoff(["alpha", "beta"]), {
      run: () => {
        throw new Error("unexpected rules source process");
      },
    });
    expect(entriesOf(h)).toEqual(
      ["alpha", "beta"].map((key) => ({
        key,
        status: "missing",
        reason: "no rules source command is set on this machine",
      })),
    );
  });

  test("strict parsing rejects the old fetch field and names it", () => {
    const oldField = ["k", "yb", "_command"].join("");
    expect(() => parse({ [oldField]: ["kb", "get"] })).toThrow(oldField);
  });

  test("allow preserves a configured command and omits an unset one", async () => {
    const file = join(dir, "policy.json");
    const grant = { profile: { rev: 1, sha256: "digest" } };
    for (const extra of [{ rules_command: ["kb", "get"] }, {}]) {
      writeFileSync(file, JSON.stringify({ agent_id: "A", command: ["agent"], ...extra }));
      await allow(file, "A", "checks", grant);
      const saved = await Bun.file(file).json();
      expect(saved.profiles.checks).toEqual(grant.profile);
      if (extra.rules_command === undefined) expect(saved).not.toHaveProperty("rules_command");
      else expect(saved.rules_command).toEqual(extra.rules_command);
    }
  });

  test("it takes the owner's command and refuses an empty one", () => {
    expect(parse({ rules_command: ["/opt/kb", "get"] }).rules_command).toEqual(["/opt/kb", "get"]);
    expect(() => parse({ rules_command: [] })).toThrow();
    expect(() => parse({ rules_command: [""] })).toThrow();
  });
});

describe("resolving the knowledge-base entries of the rules", () => {
  test("each key gets its current text, in the order of the keys", async () => {
    const rules_command = fake(
      "kb",
      '[ "$1" = get ] && [ "$#" -eq 2 ] || exit 2; echo "text of $2"',
    );
    const cfg = parseRunnerConfig(
      "policy.json",
      JSON.stringify({ agent_id: "A", rules_command }),
      "A",
      false,
    );
    const h = await resolveRules(cfg, handoff(["alpha", "beta-2"]));
    expect(entriesOf(h)).toEqual([
      { key: "alpha", status: "found", text: "text of alpha" },
      { key: "beta-2", status: "found", text: "text of beta-2" },
    ]);
    expect((h.rules as { text: string }).text).toBe("build with bun");
  });

  test("an entry that does not exist is missing with the reason; the others are filled", async () => {
    const rules_command = fake(
      "some",
      'for last; do :; done; if [ "$last" = gone ]; then echo "entry gone does not exist" >&2; exit 1; fi; echo "text of $last"',
    );
    const h = await resolveRules({ rules_command }, handoff(["first", "gone", "last"]));
    const e = entriesOf(h);
    expect(e[0]).toEqual({ key: "first", status: "found", text: "text of first" });
    expect(e[1]?.status).toBe("missing");
    expect(e[1]?.reason).toContain("entry gone does not exist");
    expect(e[2]).toEqual({ key: "last", status: "found", text: "text of last" });
  });

  test("a command that is not installed marks every entry missing", async () => {
    const h = await resolveRules({ rules_command: [join(dir, "no-such-kb")] }, handoff(["a", "b"]));
    const e = entriesOf(h);
    expect(e.map((x) => x.status)).toEqual(["missing", "missing"]);
    expect(e[0]?.reason).toContain("cannot start");
  });

  test("a command that exits non-zero marks every entry missing", async () => {
    const h = await resolveRules(
      { rules_command: fake("bad", "echo boom >&2; exit 3") },
      handoff(["a", "b"]),
    );
    const e = entriesOf(h);
    expect(e.map((x) => x.status)).toEqual(["missing", "missing"]);
    expect(e[0]?.reason).toContain("status 3");
    expect(e[0]?.reason).toContain("boom");
  });

  test("a command that takes too long is stopped and marks every entry missing", async () => {
    const h = await resolveRules({ rules_command: fake("slow", "sleep 20") }, handoff(["a", "b"]), {
      timeoutMs: 300,
    });
    const e = entriesOf(h);
    expect(e.map((x) => x.status)).toEqual(["missing", "missing"]);
    expect(e[0]?.reason).toContain("ran longer than");
  });

  test("a command that prints too much marks every entry missing", async () => {
    const h = await resolveRules(
      { rules_command: fake("loud", "yes text | head -c 5000") },
      handoff(["a", "b"]),
      { maxOutput: 1000 },
    );
    const e = entriesOf(h);
    expect(e.map((x) => x.status)).toEqual(["missing", "missing"]);
    expect(e[0]?.reason).toContain("wrote more than 1000 bytes");
  });

  test("an entry with no text is missing", async () => {
    const h = await resolveRules({ rules_command: fake("empty", "true") }, handoff(["a"]));
    expect(entriesOf(h)[0]).toMatchObject({ status: "missing" });
  });

  test("a handoff without rules, or with no keys, makes no call to the command", async () => {
    writeFileSync(calls, "");
    const rules_command = fake("never", "echo x");
    const none = { run: { id: "R1" } };
    expect(await resolveRules({ rules_command }, none)).toBe(none);
    const bare = handoff([]);
    expect(await resolveRules({ rules_command }, bare)).toBe(bare);
    expect(await Bun.file(calls).text()).toBe("");
  });
});

describe("the command comes from the role value first, then the machine routing", () => {
  const configWith = (name: string, routing?: Record<string, unknown>): string => {
    const config = join(dir, name);
    mkdirSync(stateDir(config), { recursive: true });
    if (routing !== undefined)
      writeFileSync(join(stateDir(config), "routing.json"), JSON.stringify(routing));
    return config;
  };
  /** A fake `run` that records the programs it was asked for. */
  const recorder = () => {
    const ran: string[] = [];
    const run = async (argv: string[]) => {
      ran.push(argv.join(" "));
      return new Done(0, "text", "", undefined, 0);
    };
    return { ran, run };
  };

  test("a role file without the command uses the routing command", async () => {
    const config = configWith("c1", { rules_command: ["routing-program", "get"] });
    const { ran, run } = recorder();
    const h = await resolveRulesFor({}, config, handoff(["alpha"]), { run });
    expect(ran).toEqual(["routing-program get alpha"]);
    expect(entriesOf(h)).toEqual([{ key: "alpha", status: "found", text: "text" }]);
  });

  test("the role command wins over the routing command", async () => {
    const config = configWith("c2", { rules_command: ["routing-program"] });
    const { ran, run } = recorder();
    await resolveRulesFor({ rules_command: ["role-program"] }, config, handoff(["alpha"]), { run });
    expect(ran).toEqual(["role-program alpha"]);
  });

  test("the role command is used when routing has none", async () => {
    const config = configWith("c3", {});
    const { ran, run } = recorder();
    await resolveRulesFor({ rules_command: ["role-program"] }, config, handoff(["alpha"]), { run });
    expect(ran).toEqual(["role-program alpha"]);
  });

  test("with neither set the entries are missing", async () => {
    for (const config of [configWith("c4", {}), configWith("c4b")]) {
      const { ran, run } = recorder();
      const h = await resolveRulesFor({}, config, handoff(["alpha"]), { run });
      expect(ran).toEqual([]);
      expect(entriesOf(h)).toEqual([
        {
          key: "alpha",
          status: "missing",
          reason: "no rules source command is set on this machine",
        },
      ]);
    }
  });
});
