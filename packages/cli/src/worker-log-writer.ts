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
  const readers = [child.stdout.getReader(), child.stderr.getReader()];
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const boundShutdown = () => {
    deadline ??= setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      for (const reader of readers) void reader.cancel().catch(() => {});
    }, 2000);
  };
  const extendDrain = () => {
    if (child.exitCode === null || deadline === undefined) return;
    clearTimeout(deadline);
    deadline = undefined;
    boundShutdown();
  };
  const stop = () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    boundShutdown();
  };
  process.on("SIGUSR1", reopen);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const drain = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < chunk.length) offset += writeSync(fd, chunk, offset, chunk.length - offset);
      if (chunk.length > 0) extendDrain();
    }
  };
  try {
    const [, , code] = await Promise.all([
      drain(readers[0]!),
      drain(readers[1]!),
      child.exited.then((code) => {
        boundShutdown();
        return code;
      }),
    ]);
    return code;
  } finally {
    clearTimeout(deadline);
    process.off("SIGUSR1", reopen);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    closeSync(fd);
  }
}
