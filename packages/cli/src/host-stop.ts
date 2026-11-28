/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The host's stop signal for its whole life (crates/hmu/src/host_stop.rs):
// one listener, made when the host starts, records SIGINT or SIGTERM, and
// every wait looks at it, so a stop that comes while the host is idle,
// sleeping, uploading or posting is never lost.

export class Stop implements Disposable {
  #set = false;
  readonly #waiters = new Set<() => void>();
  readonly #onSignal = () => this.trigger();

  /** Listen to SIGINT and SIGTERM from now on (`signals: false` in tests). */
  constructor(signals = true) {
    if (signals) {
      process.on("SIGINT", this.#onSignal);
      process.on("SIGTERM", this.#onSignal);
    }
  }

  /** Stop now, as a signal would. */
  trigger(): void {
    this.#set = true;
    for (const w of this.#waiters) w();
    this.#waiters.clear();
  }

  /** Whether a stop arrived. */
  get isSet(): boolean {
    return this.#set;
  }

  /** Resolves when a stop arrived, at once if it already did. */
  stopped(): Promise<void> {
    if (this.#set) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.add(resolve));
  }

  /** Wait for `sleep`, or until a stop; whether it stopped. */
  async sleep(sleep: Promise<void>): Promise<boolean> {
    await Promise.race([sleep, this.stopped()]);
    return this.#set;
  }

  [Symbol.dispose](): void {
    process.off("SIGINT", this.#onSignal);
    process.off("SIGTERM", this.#onSignal);
  }
}
