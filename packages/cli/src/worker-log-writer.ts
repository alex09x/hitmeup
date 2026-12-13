/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { closeSync, openSync, writeSync } from "node:fs";

/** Own both pipes and the append descriptor. SIGUSR1 switches to the current path. */
export async function writeWorkerLog(path: string, command: string[]): Promise<number> {
  let fd = openSync(path, "a");
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const reopen = () => {
    const next = openSync(path, "a");
    closeSync(fd);
    fd = next;
  };
  const stop = () => child.kill("SIGTERM");
  process.on("SIGUSR1", reopen);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) {
      let offset = 0;
      while (offset < chunk.length) offset += writeSync(fd, chunk, offset, chunk.length - offset);
    }
  };
  try {
    const [, , code] = await Promise.all([drain(child.stdout), drain(child.stderr), child.exited]);
    return code;
  } finally {
    process.off("SIGUSR1", reopen);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    closeSync(fd);
  }
}
