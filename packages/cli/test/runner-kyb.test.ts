/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The KYB entries of the rules are fetched by the machine's command, with a
// fake `kyb` here: found, missing, absent, failing, slow, too loud.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KYB_COMMAND, parseRunnerConfig } from "../src/runner-config.ts";
import { resolveRules } from "../src/runner-kyb.ts";

const dir = mkdtempSync(join(tmpdir(), "hmu-kyb-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fake kyb: a script that is called with the key last; `calls` lists the keys it got. */
const calls = join(dir, "calls");
function fake(name: string, body: string): string[] {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\necho "$@" >> ${calls}\n${body}\n`);
  chmodSync(file, 0o755);
  return [file];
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

  test("it defaults to kyb get and a config file without it still loads", () => {
    expect(parse({}).kyb_command).toEqual([...KYB_COMMAND]);
    expect(KYB_COMMAND).toEqual(["kyb", "get"]);
  });

  test("it takes the owner's command and refuses an empty one", () => {
    expect(parse({ kyb_command: ["/opt/kyb", "read"] }).kyb_command).toEqual(["/opt/kyb", "read"]);
    expect(() => parse({ kyb_command: [] })).toThrow();
    expect(() => parse({ kyb_command: [""] })).toThrow();
  });
});

describe("resolving the KYB entries of the rules", () => {
  test("each key gets its current text, in the order of the keys", async () => {
    const kyb_command = fake("ok", 'for last; do :; done; echo "text of $last"');
    const h = await resolveRules({ kyb_command }, handoff(["alpha", "beta-2"]));
    expect(entriesOf(h)).toEqual([
      { key: "alpha", status: "found", text: "text of alpha" },
      { key: "beta-2", status: "found", text: "text of beta-2" },
    ]);
    expect((h.rules as { text: string }).text).toBe("build with bun");
  });

  test("an entry that does not exist is missing with the reason; the others are filled", async () => {
    const kyb_command = fake(
      "some",
      'for last; do :; done; if [ "$last" = gone ]; then echo "entry gone does not exist" >&2; exit 1; fi; echo "text of $last"',
    );
    const h = await resolveRules({ kyb_command }, handoff(["first", "gone", "last"]));
    const e = entriesOf(h);
    expect(e[0]).toEqual({ key: "first", status: "found", text: "text of first" });
    expect(e[1]?.status).toBe("missing");
    expect(e[1]?.reason).toContain("entry gone does not exist");
    expect(e[2]).toEqual({ key: "last", status: "found", text: "text of last" });
  });

  test("a command that is not installed marks every entry missing", async () => {
    const h = await resolveRules({ kyb_command: [join(dir, "no-such-kyb")] }, handoff(["a", "b"]));
    const e = entriesOf(h);
    expect(e.map((x) => x.status)).toEqual(["missing", "missing"]);
    expect(e[0]?.reason).toContain("cannot start");
  });

  test("a command that exits non-zero marks every entry missing", async () => {
    const h = await resolveRules(
      { kyb_command: fake("bad", "echo boom >&2; exit 3") },
      handoff(["a", "b"]),
    );
    const e = entriesOf(h);
    expect(e.map((x) => x.status)).toEqual(["missing", "missing"]);
    expect(e[0]?.reason).toContain("status 3");
    expect(e[0]?.reason).toContain("boom");
  });

  test("a command that takes too long is stopped and marks every entry missing", async () => {
    const h = await resolveRules({ kyb_command: fake("slow", "sleep 20") }, handoff(["a", "b"]), {
      timeoutMs: 300,
    });
    const e = entriesOf(h);
    expect(e.map((x) => x.status)).toEqual(["missing", "missing"]);
    expect(e[0]?.reason).toContain("ran longer than");
  });

  test("a command that prints too much marks every entry missing", async () => {
    const h = await resolveRules(
      { kyb_command: fake("loud", "yes text | head -c 5000") },
      handoff(["a", "b"]),
      { maxOutput: 1000 },
    );
    const e = entriesOf(h);
    expect(e.map((x) => x.status)).toEqual(["missing", "missing"]);
    expect(e[0]?.reason).toContain("wrote more than 1000 bytes");
  });

  test("an entry with no text is missing", async () => {
    const h = await resolveRules({ kyb_command: fake("empty", "true") }, handoff(["a"]));
    expect(entriesOf(h)[0]).toMatchObject({ status: "missing" });
  });

  test("a handoff without rules, or with no keys, makes no call to the command", async () => {
    writeFileSync(calls, "");
    const kyb_command = fake("never", "echo x");
    const none = { run: { id: "R1" } };
    expect(await resolveRules({ kyb_command }, none)).toBe(none);
    const bare = handoff([]);
    expect(await resolveRules({ kyb_command }, bare)).toBe(bare);
    expect(await Bun.file(calls).text()).toBe("");
  });
});
