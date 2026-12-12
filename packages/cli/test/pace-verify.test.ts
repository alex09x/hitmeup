/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LimitReading, paceVerify } from "../src/pace-verify-cmd.ts";
import { verdictFile } from "../src/pace-verify-state.ts";
import { verdict } from "../src/pace-verify-verdict.ts";

const ok = {
  start: { claude: 0.8, codex: 0.2 },
  end: { claude: 0.6, codex: 0.4 },
  share: { claude: 0.66, codex: 0.34 },
  forecast: { claude: 0.1, codex: 0.05 },
};

describe("verdict", () => {
  test("passes when every check holds", () => {
    const v = verdict(ok);
    expect(v.pass).toBe(true);
    expect(v.failed).toEqual([]);
    expect(v.gap_before).toBeCloseTo(0.6);
    expect(v.gap_after).toBeCloseTo(0.2);
  });
  test("fails on Codex share below one third", () => {
    expect(verdict({ ...ok, share: { claude: 0.7, codex: 0.3 } }).failed).toEqual(["codex_share"]);
  });
  test("fails when the gap grew", () => {
    const v = verdict({ ...ok, end: { claude: 0.9, codex: 0.1 } });
    expect(v.failed).toEqual(["gap_shrank"]);
  });
  test("fails when a forecast runs out before the reset", () => {
    expect(verdict({ ...ok, forecast: { claude: -1.4, codex: 0.1 } }).failed).toEqual([
      "claude_not_running_out",
    ]);
    expect(verdict({ ...ok, forecast: { claude: 0.1, codex: -0.01 } }).failed).toEqual([
      "codex_not_running_out",
    ]);
  });
});

const DAY = 24 * 3600 * 1000;

function rig(opts: { end?: LimitReading[]; start?: LimitReading[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pace-verify-"));
  const s = { t: 1_000_000, log: [] as string[], out: "" };
  const startRep = opts.start ?? [
    { tool: "claude", left: 0.8 },
    { tool: "codex", left: 0.2 },
  ];
  const endRep = opts.end ?? [
    { tool: "claude", left: 0.6, forecast: 0.1, build_fix_share: 0.66 },
    { tool: "codex", left: 0.4, forecast: 0.05, build_fix_share: 0.34 },
  ];
  let reads = 0;
  const deps = () => ({
    now: () => s.t,
    sleep: async (ms: number) => {
      s.t += ms;
    },
    deploy: async () => {
      s.log.push("deploy");
    },
    limits: async () => {
      reads++;
      s.log.push(`read@${s.t}`);
      return reads === 1 ? startRep : endRep;
    },
    stateFile: join(dir, "state.json"),
    waitMs: DAY,
    out: (t: string) => {
      s.out += t;
    },
  });
  return { s, deps, dir, state: join(dir, "state.json") };
}

describe("paceVerify", () => {
  test("deploys, records the start, waits a day, writes the verdict", async () => {
    const r = rig();
    expect(await paceVerify(r.deps())).toBe(true);
    expect(r.s.log[0]).toBe("deploy");
    expect(r.s.log[1]).toBe("read@1000000");
    expect(r.s.log[2]).toBe(`read@${1_000_000 + DAY}`);
    const v = JSON.parse(readFileSync(verdictFile(r.state), "utf8"));
    expect(v.start.left).toEqual({ claude: 0.8, codex: 0.2 });
    expect(v.end.left).toEqual({ claude: 0.6, codex: 0.4 });
    expect(v.gap_before).toBeCloseTo(0.6);
    expect(v.gap_after).toBeCloseTo(0.2);
    expect(v.pass).toBe(true);
  });

  test("a restart continues: no deploy, the start is kept, an elapsed day is used at once", async () => {
    const r = rig();
    writeFileSync(
      r.state,
      JSON.stringify({ at: 1_000_000 - DAY - 5, left: { claude: 0.9, codex: 0.1 } }),
    );
    const slept: number[] = [];
    const d = r.deps();
    const end = [
      { tool: "claude", left: 0.6, forecast: 0.1, build_fix_share: 0.66 },
      { tool: "codex", left: 0.4, forecast: 0.05, build_fix_share: 0.34 },
    ];
    const limits = async () => end;
    expect(await paceVerify({ ...d, limits, sleep: async (ms) => void slept.push(ms) })).toBe(true);
    expect(r.s.log).not.toContain("deploy");
    expect(slept).toEqual([]);
    const v = JSON.parse(readFileSync(verdictFile(r.state), "utf8"));
    expect(v.start.left).toEqual({ claude: 0.9, codex: 0.1 });
  });

  test("a failed check gives false", async () => {
    const r = rig({
      end: [
        { tool: "claude", left: 0.6, forecast: 0.1, build_fix_share: 0.8 },
        { tool: "codex", left: 0.4, forecast: 0.05, build_fix_share: 0.2 },
      ],
    });
    expect(await paceVerify(r.deps())).toBe(false);
    expect(r.s.out).toContain("FAIL (codex_share)");
  });

  test("a report without the pace fields fails with a clear message", async () => {
    const r = rig({
      end: [
        { tool: "claude", left: 0.6 },
        { tool: "codex", left: 0.4 },
      ],
    });
    await expect(paceVerify(r.deps())).rejects.toThrow(/pace fields are missing/);
  });
});
