/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A turn error with code -32003: the exhausted week, in the parser and in a Run.

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quotaErrorWeek } from "../src/route-quota-limit.ts";
import { Feed } from "../src/run-activity.ts";
import { runAcp, type Session } from "../src/runner-acp.ts";

const RESET = "2026-12-03T20:30:37.000Z";
const RESET_SECS = Math.floor(Date.parse(RESET) / 1000);

describe("quotaErrorWeek", () => {
  test("pool, meter and resetsAt give the exhausted week", () => {
    const e = {
      code: -32003,
      message: "x",
      data: { poolId: "plan", meterId: "m", resetsAt: RESET },
    };
    expect(quotaErrorWeek(e, 7)).toEqual({ weekly_left: 0, resets_at: RESET_SECS, at: 7 });
  });
  test("no resetsAt gives no week", () => {
    expect(
      quotaErrorWeek({ code: -32003, data: { poolId: "plan", meterId: "m" } }, 7),
    ).toBeUndefined();
    expect(quotaErrorWeek({ code: -32003 }, 7)).toBeUndefined();
  });
  test("resetsAt without poolId and meterId still gives the week", () => {
    const w = quotaErrorWeek({ code: -32003, data: { resetsAt: RESET } }, 7);
    expect(w?.weekly_left).toBe(0);
    expect(w?.resets_at).toBe(RESET_SECS);
  });
  test("another code gives no week", () => {
    expect(quotaErrorWeek({ code: -32000, data: { resetsAt: RESET } }, 7)).toBeUndefined();
    expect(quotaErrorWeek({ data: { resetsAt: RESET } }, 7)).toBeUndefined();
  });
});

const fixture = join(import.meta.dir, "fixtures/fixture-acp.ts");
const never = new Promise<string>(() => {});

describe("a turn failing with -32003", () => {
  test("the Run stores weekly_left 0 and the data's resetsAt", async () => {
    const d = mkdtempSync(join(tmpdir(), "hmu-acp-limit-"));
    const s: Session = {
      cwd: d,
      prompt: "do it",
      options: {},
      feed: new Feed("acp", d),
      week: {},
      claude: {},
      provider: "claude",
      want: { model: [] },
    };
    const error = {
      code: -32003,
      message: "quota exhausted",
      data: { poolId: "plan", meterId: "week", resetsAt: RESET },
    };
    await runAcp(
      [process.execPath, fixture],
      [["FIXTURE_ACP_PROMPT_ERROR", JSON.stringify(error)]],
      s,
      20_000,
      never,
    );
    expect(s.week.seen?.weekly_left).toBe(0);
    expect(s.week.seen?.resets_at).toBe(RESET_SECS);
  });
});
