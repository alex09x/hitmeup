/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu pace-verify`: the stand verification of the pace as one command. It
// deploys, records the starting weekly 'left' of Claude and Codex, waits a
// day (resumable through the state file), reads the limits report again and
// writes and prints the verdict. Exit status 1 when a check fails.

import type { Command } from "commander";
import type { Env } from "./env.ts";
import { Failure } from "./failure.ts";
import { standDeploy, standLimits } from "./pace-verify-stand.ts";
import {
  loadStart,
  type StartRecord,
  saveStart,
  saveVerdict,
  type VerdictRecord,
} from "./pace-verify-state.ts";
import { type ByProvider, PROVIDERS, verdict } from "./pace-verify-verdict.ts";

const CHUNK_MS = 3600 * 1000;

/** The part of a limit the verification reads (the limits report of `route`). */
export interface LimitReading {
  tool: string;
  left?: number | null;
  forecast?: number | null;
  build_fix_share?: number | null;
}

export interface PaceVerifyDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The stand deploy step: the complete build is on the stand when it returns. */
  deploy(): Promise<void>;
  limits(): Promise<LimitReading[]>;
  stateFile: string;
  waitMs: number;
  out(text: string): void;
}

function pick(
  all: LimitReading[],
  field: "left" | "forecast" | "build_fix_share",
  when: string,
): ByProvider {
  const r = { claude: 0, codex: 0 };
  for (const p of PROVIDERS) {
    const v = all.find((l) => l.tool === p)?.[field];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Failure(
        1,
        `The limits report has no ${field} for ${p} ${when}: the pace fields are missing, so nothing can be verified.`,
        "pace_fields_missing",
      );
    }
    r[p] = v;
  }
  return r;
}

/** Run the verification; true when every check passed. */
export async function paceVerify(d: PaceVerifyDeps): Promise<boolean> {
  let start: StartRecord | undefined = loadStart(d.stateFile);
  if (start === undefined) {
    await d.deploy();
    const left = pick(await d.limits(), "left", "at the start");
    start = { at: d.now(), left };
    saveStart(d.stateFile, start);
    d.out(`pace-verify: started; claude left ${left.claude}, codex left ${left.codex}\n`);
  } else {
    d.out("pace-verify: continuing from the saved start record\n");
  }
  const due = start.at + d.waitMs;
  for (let rest = due - d.now(); rest > 0; rest = due - d.now()) {
    await d.sleep(Math.min(rest, CHUNK_MS));
  }
  const report = await d.limits();
  const left = pick(report, "left", "at the end");
  const share = pick(report, "build_fix_share", "at the end");
  const forecast = pick(report, "forecast", "at the end");
  const v = verdict({ start: start.left, end: left, share, forecast });
  const record: VerdictRecord = {
    ...v,
    start,
    end: { at: d.now(), left },
    build_fix_share: share,
    forecast,
  };
  const file = saveVerdict(d.stateFile, record);
  d.out(`${JSON.stringify(record, null, 2)}\n`);
  d.out(`pace-verify: ${v.pass ? "PASS" : `FAIL (${v.failed.join(", ")})`}; verdict in ${file}\n`);
  return v.pass;
}

interface Options {
  state: string;
  project: string;
  waitHours: string;
}

/** Add `hmu pace-verify` to `root`. */
export function paceVerifyCommand(root: Command, env: Env): void {
  root
    .command("pace-verify")
    .description("verify the model-choice pace on the stand: deploy, wait a day, check convergence")
    .requiredOption("--state <file>", "the state file; the verdict record is written next to it")
    .requiredOption(
      "--project <name>",
      "the project whose deploy rule (setting deploy_rule) is the stand deploy step",
    )
    .option("--wait-hours <n>", "how long to wait between the readings", "24")
    .action(async (o: Options) => {
      const ok = await paceVerify({
        now: () => env.now(),
        sleep: (ms) => env.sleep(ms),
        deploy: async () => (await standDeploy(env, o.project))(),
        limits: standLimits(env),
        stateFile: o.state,
        waitMs: Number(o.waitHours) * 3600 * 1000,
        out: (t) => env.out(t),
      });
      if (!ok) throw new Failure(1, "", "pace_verify_failed");
    });
}
