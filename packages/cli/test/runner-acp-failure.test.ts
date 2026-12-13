/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A failed ACP session: the reason of the Run starts with the error the agent
// answered with, and only after it comes the end of the adapter's stderr.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Feed } from "../src/run-activity.ts";
import { runAcp } from "../src/runner-acp.ts";
import { acpFailure } from "../src/runner-acp-error.ts";
import { Done } from "../src/runner-exec.ts";
import { requireInfrastructure } from "../src/runner-infrastructure.ts";

const never = new Promise<string>(() => {});
const fixture = join(import.meta.dir, "fixtures/fixture-acp.ts");

test("a missing ACP executable and an adapter that exits before initialization interrupt the Run", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "hmu-acp-start-"));
  for (const [argv, reason] of [
    [[join(cwd, "missing")], "cannot start"],
    [["/bin/sh", "-c", "exit 3"], "exited before work began"],
  ] as const) {
    const done = await runAcp(
      [...argv],
      [],
      {
        cwd,
        prompt: "do it",
        options: {},
        feed: new Feed("acp", cwd),
        week: {},
        claude: {},
      },
      5_000,
      never,
    );
    expect(() => requireInfrastructure(done, true)).toThrow(reason);
  }
});

test("check diagnostics distinguish exhausted disks and unavailable nodes from a red check", () => {
  const cases: [string, string][] = [
    ["write: ENOSPC", "Insufficient disk space"],
    ["CHECK: FAILED at: no build node answered", "No build node"],
  ];
  for (const [diagnostic, reason] of cases) {
    expect(() => requireInfrastructure(new Done(1, "", diagnostic, undefined, 0))).toThrow(reason);
  }
  expect(() =>
    requireInfrastructure(new Done(1, "2 tests failed", "", undefined, 0)),
  ).not.toThrow();
});

test("a check's stdout that only mentions a disk error is a red check, not a machine interruption", () => {
  const stdout = "expect(err).toBe('no space left on device')\n2 tests failed";
  expect(() => requireInfrastructure(new Done(1, stdout, "", undefined, 0))).not.toThrow();
  expect(() => requireInfrastructure(new Done(1, "", "write: ENOSPC", undefined, 0))).toThrow(
    "Insufficient disk space",
  );
});

async function failing(error: unknown, extra: [string, string][] = []) {
  const d = mkdtempSync(join(tmpdir(), "hmu-acp-fail-"));
  const s = {
    cwd: d,
    prompt: "do it",
    options: {},
    feed: new Feed("acp", d),
    week: {},
    claude: {},
    want: { model: [] },
  };
  const set: [string, string][] = [["FIXTURE_ACP_PROMPT_ERROR", JSON.stringify(error)], ...extra];
  return runAcp([process.execPath, fixture], set, s, 20_000, never);
}

describe("a failed ACP session", () => {
  test("the Run reason starts with the error, its code and data, then the end of stderr", async () => {
    const done = await failing({
      message: "Internal error",
      code: -32603,
      data: { details: "auto mode refused kb_get" },
    });
    expect(done.exit).toBe(1);
    expect(() => requireInfrastructure(done, true)).not.toThrow();
    expect(done.err.length).toBeGreaterThan(40_000);
    expect(done.err).toContain("[session/create] sessionId=s1199 phase=register");
    expect(done.err).not.toContain("the ACP session failed");
    const why = done.why("the agent");
    expect(why.startsWith("the ACP session failed: Internal error")).toBe(true);
    const code = why.indexOf("-32603");
    const data = why.indexOf("auto mode refused kb_get");
    const debug = why.indexOf("[session/create]");
    expect(code).toBeGreaterThan(0);
    expect(data).toBeGreaterThan(code);
    expect(debug).toBeGreaterThan(data);
    expect(why.length).toBeLessThan(2500);
  });

  test("a child that neither closes stderr nor exits still gives Done after the bounded wait", async () => {
    const done = await failing({ message: "Internal error", code: -32603 }, [
      ["FIXTURE_ACP_KEEP_OPEN", "1"],
    ]);
    // Not the 20 s limit: the exit and the reason come from the session itself.
    expect(done.exit).toBe(1);
    expect(done.err).toContain("[session/create] sessionId=s1199 phase=register");
    expect(done.why("the agent").startsWith("the ACP session failed: Internal error")).toBe(true);
  }, 15_000);

  test("an adapter that stays up after its turn with stderr open is stopped at once, its stderr kept", async () => {
    const d = mkdtempSync(join(tmpdir(), "hmu-acp-stay-"));
    const pidFile = join(d, "pid");
    const s = {
      cwd: d,
      prompt: "do it",
      options: {},
      feed: new Feed("acp", d),
      week: {},
      claude: {},
      want: { model: [] },
    };
    const set: [string, string][] = [
      ["FIXTURE_ACP_STDERR", "first line\nlast line without newline"],
      ["FIXTURE_ACP_PID_FILE", pidFile],
    ];
    const t0 = performance.now();
    const done = await runAcp([process.execPath, fixture], set, s, 20_000, never);
    const took = performance.now() - t0;
    expect(done.exit).toBe(0);
    expect(took).toBeLessThan(1500);
    expect(done.err).toContain("first line\nlast line without newline");
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(1);
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(20);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  }, 15_000);

  test("an error without data still starts the reason", async () => {
    const why = (await failing({ message: "no data here", code: -32000 })).why("the agent");
    expect(why.startsWith("the ACP session failed: no data here")).toBe(true);
    expect(why).toContain("-32000");
  });

  test("an Error, a string or another value gives its text", () => {
    expect(acpFailure(new Error("cut off"))).toBe("the ACP session failed: cut off");
    expect(acpFailure("plain text")).toBe("the ACP session failed: plain text");
    expect(acpFailure(42)).toBe("the ACP session failed: 42");
    expect(acpFailure({ code: 7 })).toStartWith("the ACP session failed: ");
  });

  test("a huge data field is cut with a marker", () => {
    const text = acpFailure({ message: "m", code: 1, data: "d".repeat(50_000) });
    expect(text.length).toBeLessThan(1200);
    expect(text).toContain("[cut]");
  });
});
