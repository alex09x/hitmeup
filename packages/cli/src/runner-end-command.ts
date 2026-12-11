/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end-of-run step: the commands the machine owner set in the worker file
// (`end_of_run` in routing.json) run in order for a Run's folder, with `{path}`
// in every argument replaced by that folder. Every outcome is logged in one
// line with the first line of the command's output; a failure, a timeout or a
// program that cannot start never fails the Run.

export type EndOfRun = {
  /** Argv arrays, run one after the other. */
  commands: string[][];
  /** Longest wait for one command, in seconds. */
  timeout_s: number;
};

export type EndCommandOptions = {
  /** What to run; nothing without it. */
  setting?: EndOfRun | undefined;
  /** Where the log lines go. */
  log?: (line: string) => void;
};

/** The argv of `command` for the Run folder `path`. */
export const expandArgs = (command: string[], path: string): string[] =>
  command.map((a) => a.split("{path}").join(path));

type Result = "ok" | "failed" | "timed out" | "could not start";

const CAPTURE_LIMIT = 64 * 1024;
const LINE_LIMIT = 200;

type Sink = { chunks: Uint8Array[]; size: number };

/** Read a stream to its end into `sink`, keeping at most CAPTURE_LIMIT bytes. Never throws. */
async function capture(stream: unknown, sink: Sink): Promise<void> {
  if (!(stream instanceof ReadableStream)) return;
  try {
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      if (sink.size < CAPTURE_LIMIT) {
        const part = chunk.subarray(0, CAPTURE_LIMIT - sink.size);
        sink.chunks.push(part);
        sink.size += part.length;
      }
    }
  } catch {
    // Keep what was read.
  }
}

const sinkText = (sink: Sink): string => Buffer.concat(sink.chunks).toString("utf8");

/** The first line of the text as is, cut and cleaned for the log. */
export function firstLine(text: string): string {
  const line = (text.split(/\r\n|\n|\r/, 1)[0] ?? "").slice(0, LINE_LIMIT);
  if (line === "") return "(no output)";
  let out = "";
  for (const ch of line) {
    const c = ch.charCodeAt(0);
    out += c < 0x20 || (c >= 0x7f && c <= 0x9f) ? " " : ch;
  }
  return out;
}

async function runOne(argv: string[], timeoutMs: number): Promise<[Result, string]> {
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch {
    return ["could not start", ""];
  }
  const outSink: Sink = { chunks: [], size: 0 };
  const errSink: Sink = { chunks: [], size: 0 };
  const done = Promise.all([capture(p.stdout, outSink), capture(p.stderr, errSink)]);
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    p.kill("SIGKILL");
  }, timeoutMs);
  let code: number;
  try {
    code = await p.exited;
  } finally {
    clearTimeout(timer);
  }
  // A grandchild may hold the pipes open; wait for them only briefly and
  // keep what was read so far.
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<void>((r) => {
    graceTimer = setTimeout(r, 1000);
  });
  await Promise.race([done, grace]);
  clearTimeout(graceTimer);
  const output = sinkText(outSink) + sinkText(errSink);
  if (late) return ["timed out", output];
  return [code === 0 ? "ok" : "failed", output];
}

/** Run the configured commands for the Run folder `path`. Never throws. */
export async function runEndCommands(path: string, opts: EndCommandOptions = {}): Promise<void> {
  const setting = opts.setting;
  if (setting === undefined) return;
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  for (const [i, command] of setting.commands.entries()) {
    let result: Result = "failed";
    let text = "";
    try {
      [result, text] = await runOne(expandArgs(command, path), setting.timeout_s * 1000);
    } catch {
      // The command failed in a way we cannot describe.
    }
    try {
      log(`end-of-run command ${i + 1} ${result} for ${path}: ${firstLine(text)}`);
    } catch {
      // A log that fails is no fault of the Run.
    }
  }
}
