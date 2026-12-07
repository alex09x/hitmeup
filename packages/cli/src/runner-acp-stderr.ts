/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The standard error of an ACP adapter, kept for the Run's reason: the last
// 64 KB it wrote, and a bounded wait for the stream to close.

import type { Readable } from "node:stream";

/** How much of the adapter's stderr is kept (its end). */
export const STDERR_CAP = 64 * 1024;

/** How long the end of a session waits for stderr to close at most. */
export const STDERR_WAIT_MS = 3000;

export interface Stderr {
  /** The tail of what the adapter wrote so far. */
  text(): string;
  /** Resolves when stderr is closed, or after `ms`, whichever is first. */
  settled(ms: number): Promise<void>;
}

/** Collect `stream`, keeping its tail when it passes the cap. */
export function collectStderr(stream: Readable, cap = STDERR_CAP): Stderr {
  let text = "";
  let closed = false;
  const waiting = new Set<() => void>();
  const close = () => {
    closed = true;
    for (const w of waiting) w();
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    text = (text + chunk).slice(-cap);
  });
  stream.on("close", close);
  stream.on("error", close);
  return {
    text: () => text,
    settled: (ms) =>
      new Promise((resolve) => {
        if (closed) return resolve();
        const done = () => {
          clearTimeout(timer);
          waiting.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        waiting.add(done);
      }),
  };
}
