/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The owner's review command (for example OpenCodeReview) run by the Runner
// itself, outside the reviewer's sandbox: in a Git copy of the candidate
// that has the base commit (the agent's folder is a history-less snapshot),
// with the owner's environment and network. It never throws: a command that
// is not set, is missing, fails or runs too long is a record with ran false
// and the reason, and the review goes on without it.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { review } from "@hitmeup/proto";
import { type Done, local } from "./runner-exec.ts";
import type { Git } from "./runner-git.ts";
import {
  InfrastructureFailure,
  infrastructureReason,
  requireInfrastructure,
} from "./runner-infrastructure.ts";

/** The file in the review scope that holds the command's output. */
export const OCR_FILE = "ocr-review.txt";

/** How long the command may run when the policy names no limit (s). */
export const OCR_TIMEOUT_S = 600;

export interface OcrInput {
  git: Git;
  /** The bare mirror that has both commits. */
  mirror: string;
  base: string;
  head: string;
  /** The review scope folder, beside the patch. */
  scope: string;
  /** The policy's review command; undefined when none is set. */
  command?: { argv: string[]; timeout_s?: number | undefined } | undefined;
  /** The most bytes of output kept; more stops the command. */
  maxOutput: number;
  /** Resolves with a reason when the Run is ended. */
  cancel?: Promise<string>;
}

export interface OcrResult {
  /** The output file, when the command ran. */
  file?: string;
  record: review.ReviewOcr;
}

const notRan = (reason: string, secs: number): OcrResult => ({
  record: { ran: false, secs, reason: reason.slice(0, 256) },
});

/** BASE and HEAD in one argument, replaced with the commit ids. */
export const substitute = (arg: string, base: string, head: string): string =>
  arg.replaceAll("BASE", base).replaceAll("HEAD", head);

/** The number of remarks: a printed count when there is one, else one block for any text, else none. */
export function countRemarks(out: string): number {
  const text = out.trim();
  if (text === "") return 0;
  const m =
    /(?:^|\n)\s*(?:total\s*:?\s*)?(?:found\s+)?(\d+)\s+(?:remarks?|issues?|findings?|comments?)\b/i.exec(
      text,
    );
  const n = m?.[1] === undefined ? undefined : Number(m[1]);
  return n !== undefined && Number.isSafeInteger(n) && n <= 0xffff_ffff ? n : 1;
}

function okOrThrow(d: Done, list: string[]): string {
  if (d.ok()) return d.out.trim();
  throw new Error(d.why(`git ${list[0] ?? ""}`));
}

/** A Git repository in `dir` that sees the mirror's objects, checked out at `head`. */
async function copyOf(i: OcrInput, dir: string): Promise<void> {
  const at = (list: string[]) => i.git.run(dir, undefined, list).then((d) => okOrThrow(d, list));
  await at(["init", "--quiet"]);
  const info = join(dir, ".git", "objects", "info");
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, "alternates"), `${join(i.mirror, "objects")}\n`);
  await at(["checkout", "--quiet", "--detach", "--force", i.head, "--"]);
  await at(["update-ref", "refs/heads/base", i.base]);
}

/** Run the review command; the complete output goes to a file in the scope. */
export async function runOcr(i: OcrInput): Promise<OcrResult> {
  const argv = i.command?.argv;
  if (argv === undefined || argv.length === 0) return notRan("no review command is configured", 0);
  const dir = mkdtempSync(join(tmpdir(), "hmu-ocr-"));
  const started = performance.now();
  const secs = () => (performance.now() - started) / 1000;
  try {
    try {
      await copyOf(i, dir);
    } catch (e) {
      const reason = infrastructureReason(e);
      if (reason !== undefined) throw new InfrastructureFailure(reason);
      return notRan(`cannot make the Git copy: ${(e as Error).message}`, secs());
    }
    const done = await local(
      {
        argv: argv.map((a) => substitute(a, i.base, i.head)),
        cwd: dir,
        timeoutMs: (i.command?.timeout_s ?? OCR_TIMEOUT_S) * 1000,
        maxOutput: i.maxOutput,
      },
      i.cancel,
    );
    requireInfrastructure(done);
    if (!done.ok()) return notRan(done.why(argv[0] ?? ""), done.secs);
    const text = done.err === "" ? done.out : `${done.out}\n--- stderr ---\n${done.err}`;
    const file = join(i.scope, OCR_FILE);
    try {
      mkdirSync(i.scope, { recursive: true });
      writeFileSync(file, text);
    } catch (e) {
      const reason = infrastructureReason(e);
      if (reason !== undefined) throw new InfrastructureFailure(reason);
      return notRan(`cannot write ${OCR_FILE}: ${(e as Error).message}`, done.secs);
    }
    return { file, record: { ran: true, remarks: countRemarks(done.out), secs: done.secs } };
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}
