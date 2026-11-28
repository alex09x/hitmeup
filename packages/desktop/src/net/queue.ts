/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Work done in the order it was asked, per key (crates/hitmeup-desktop
// src/bridge_queue.rs): a project's settings saves, the account's reads and
// actions, one member's changes. Each key's jobs run one after another, each
// to its end (read-back included) before the next starts; keys run
// independently of each other.

export class Queues {
  private tails = new Map<string, Promise<void>>();

  /** Run `job` after every job asked before it under `key`. */
  run(key: string, job: () => Promise<void>): void {
    const before = this.tails.get(key) ?? Promise.resolve();
    const tail = before.then(job).catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
  }
}
