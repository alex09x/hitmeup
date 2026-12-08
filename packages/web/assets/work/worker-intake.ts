/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import type {WorkerContext} from "./worker-ui.ts";

/// New project › Prepare: the owner's machine reads the repository (a URL or a
/// path on it) and answers the project's name, a short description and its
/// base branch (server routes worker/intakes.ts, the machine's
/// worker-intake.ts). Nothing is created by it: the form is filled, every
/// field still the owner's to change, until Create.

export interface IntakeAnswer {
  name: string; description: string; base: string | null;
  note: string | null;
  /** A GitHub link only: the folder of a clone found or proposed, how it is meant, the others, the suggested landing. */
  folder?: string | null; clone?: "existing" | "will_clone" | null; others?: string[];
  landing?: {mode: string; reason: string} | null;
}
/// Landing modes by wire name, as the project settings call them.
export const LANDING_MODES = ["direct", "pr_green", "pr_person", "branch"] as const;
const LANDING_TEXT: Record<string, string> = {direct: "Direct push", pr_green: "PR, land on green checks", pr_person: "PR, merged by a person", branch: "Branch only"};
export const landingText = (mode: string): string => LANDING_TEXT[mode] ?? mode;
/// Whether `s` is a GitHub repository link (https://github.com/<owner>/<name>), the form the server takes.
export const isGitHubLink = (s: string): boolean =>
  /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}?(?:\.git)?\/?$/i.test(s.trim());
export type IntakeResult = {ok: true; answer: IntakeAnswer} | {ok: false; why: string};

/// How often the answer is looked for (ms), and for how long at most.
export const POLL_MS = 1500;
export const PREPARE_MS = 5 * 60_000;

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((done, fail) => {
  const stop = () => { clearTimeout(t); fail(new DOMException("aborted", "AbortError")); };
  if (signal?.aborted) { fail(new DOMException("aborted", "AbortError")); return; }
  // Its listener goes with it, whichever ends first.
  const t = setTimeout(() => { signal?.removeEventListener("abort", stop); done(); }, ms);
  signal?.addEventListener("abort", stop, {once: true});
});

/// Ask machine `machine` to read `source`; its result, or why there is none (said as an Error).
export async function prepare(ctx: WorkerContext, machine: string, source: string,
  opts: {pollMs?: number; limitMs?: number} = {}): Promise<IntakeResult> {
  const at = "/me/workers/" + encodeURIComponent(machine) + "/intakes";
  // One limit, from the asking itself, for every request and wait (a stalled one too), and the
  // page's own end.
  const limit = new AbortController();
  let late = false;
  const timer = setTimeout(() => { late = true; limit.abort(); }, opts.limitMs ?? PREPARE_MS);
  const leave = () => limit.abort();
  if (ctx.signal?.aborted) limit.abort(); else ctx.signal?.addEventListener("abort", leave, {once: true});
  const signal = limit.signal;
  try {
    const made = await ctx.api(at, {method: "POST", body: {source}, signal});
    for (;;) {
      const k = await ctx.api(at + "/" + encodeURIComponent(made.id), {signal});
      if (k?.state === "done" && k.result) return k.result as IntakeResult;
      await sleep(opts.pollMs ?? POLL_MS, signal);
    }
  } catch (e) {
    if (late) throw new Error("The machine did not answer in time. Is `hmu worker run` running on it? Prepare again, or fill the fields yourself.");
    throw e;
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener("abort", leave);
  }
}
