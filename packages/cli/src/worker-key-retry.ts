/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { AsyncLocalStorage } from "node:async_hooks";

const FIRST_WAIT_MS = 5000;
const MAX_WAIT_MS = 60_000;
const attempt = new AsyncLocalStorage<(line: string) => boolean>();

/** Whether the lane should announce this reason. Standalone Runners already poll at 5 seconds. */
export const deferKeyCleanup = (line: string) => attempt.getStore()?.(line) ?? true;

/** Keep retry timing in this worker. The cleanup note keeps the lane pending across restarts. */
export class KeyCleanupRetries {
  readonly #waiting = new Map<string, { line: string; delay: number; until: number }>();

  ready(lane: string): boolean {
    return performance.now() >= (this.#waiting.get(lane)?.until ?? 0);
  }

  async run(lane: string, drive: () => Promise<void>): Promise<void> {
    let deferred = false;
    const wait = (line: string) => {
      deferred = true;
      const previous = this.#waiting.get(lane);
      const same = previous?.line === line;
      const delay = same ? Math.min(previous.delay * 2, MAX_WAIT_MS) : FIRST_WAIT_MS;
      this.#waiting.set(lane, { line, delay, until: performance.now() + delay });
      return !same;
    };
    try {
      await attempt.run(wait, drive);
    } finally {
      if (!deferred) this.#waiting.delete(lane);
    }
  }
}
