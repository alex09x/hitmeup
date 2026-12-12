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
//
// Beside the stop there is a drain (no Rust counterpart): a flag that says
// "take nothing new". Only the places that take new work look at it (the
// Runner's claim, the Host's take of an answer, the Queue's claim); a Run, an
// answer or a check already begun, its lease keeper, its publishing and its
// settling look at the stop alone, so a drain never cuts anything.
//
// Beside both there is a preserve request (no Rust counterpart): stop what
// runs now, but keep it recoverable. A build Run stops its agent's process
// group (TERM, then KILL), keeps its folder, writes its resume record and
// sends no end; so do a planning Run (shape, lead, coordinator job) and a
// review Run (Ticket review, plan review, question review) with the files they
// wrote; a Queue pass leaves its claim and recovery refs for the next pass to
// replay. It takes nothing new either. A signal is never a preserve: SIGINT
// and SIGTERM stay the plain stop, which fails the Run.
//
// And a handover request (no Rust counterpart): a planning Run (shape, lead,
// coordinator job) or a review Run (Ticket review, plan review, question
// review) whose agent runs detached stops waiting for it and lets it run on,
// named by its handover record; its kept record stays with no end, for the next
// worker to adopt. A Run whose agent cannot be adopted (an ACP session in the
// worker's pipes) is preserved instead. It takes nothing new either.

export class Stop implements Disposable {
  #set = false;
  #draining = false;
  #preserving = false;
  #handingOver = false;
  readonly #waiters = new Set<() => void>();
  readonly #drainWaiters = new Set<() => void>();
  readonly #preserveWaiters = new Set<() => void>();
  readonly #handoverWaiters = new Set<() => void>();
  readonly #onSignal = () => this.trigger();

  /** Listen to SIGINT and SIGTERM from now on (`signals: false` in tests). */
  constructor(signals = true) {
    if (signals) {
      process.on("SIGINT", this.#onSignal);
      process.on("SIGTERM", this.#onSignal);
    }
  }

  /** Wake every waiter once, whatever one of them does (throws, or stops again). */
  static #wake(waiters: Set<() => void>): void {
    const all = [...waiters];
    waiters.clear();
    for (const w of all) {
      try {
        w();
      } catch {
        // A waiter's own failure is its own.
      }
    }
  }

  /** Stop now, as a signal would. */
  trigger(): void {
    if (this.#set) return;
    this.#set = true;
    Stop.#wake(this.#waiters);
  }

  /** Take nothing new from now on; what is begun goes on. Set once; again changes nothing. */
  drain(): void {
    if (this.#draining) return;
    this.#draining = true;
    Stop.#wake(this.#drainWaiters);
  }

  /** Whether a drain was asked for. */
  get isDraining(): boolean {
    return this.#draining;
  }

  /** Whether no new work may be taken: a drain or a preserve was asked for, or a stop arrived. */
  get noNewWork(): boolean {
    return this.#draining || this.#set || this.#preserving || this.#handingOver;
  }

  /** Hand over what runs now (see above). Set once; again changes nothing. */
  handOver(): void {
    if (this.#handingOver) return;
    this.#handingOver = true;
    Stop.#wake(this.#handoverWaiters);
  }

  /** Whether a handover was asked for. */
  get isHandingOver(): boolean {
    return this.#handingOver;
  }

  /** Resolves when a handover was asked for, at once if it was. */
  handingOver(): Promise<void> {
    if (this.#handingOver) return Promise.resolve();
    return new Promise((resolve) => this.#handoverWaiters.add(resolve));
  }

  /** Stop what runs now and keep it recoverable (see above). Set once; again changes nothing. */
  preserve(): void {
    if (this.#preserving) return;
    this.#preserving = true;
    Stop.#wake(this.#preserveWaiters);
  }

  /** Whether a preserve was asked for. */
  get isPreserving(): boolean {
    return this.#preserving;
  }

  /** Resolves when a preserve was asked for, at once if it was. */
  preserved(): Promise<void> {
    if (this.#preserving) return Promise.resolve();
    return new Promise((resolve) => this.#preserveWaiters.add(resolve));
  }

  /** Whether the work begun must end now: a stop arrived or a preserve was asked for. */
  get isHalted(): boolean {
    return this.#set || this.#preserving;
  }

  /** Resolves when a stop arrived or a preserve was asked for: what came first. */
  halted(): Promise<"stop" | "preserve"> {
    if (this.#set) return Promise.resolve("stop");
    if (this.#preserving) return Promise.resolve("preserve");
    return Promise.race([
      this.stopped().then(() => "stop" as const),
      this.preserved().then(() => "preserve" as const),
    ]);
  }

  /** Resolves when a drain was asked for, at once if it was. */
  draining(): Promise<void> {
    if (this.#draining) return Promise.resolve();
    return new Promise((resolve) => this.#drainWaiters.add(resolve));
  }

  /** Call `f` when a drain is asked for (at once if it was); how to stop waiting for it. */
  onDrain(f: () => void): () => void {
    if (this.#draining) {
      f();
      return () => {};
    }
    this.#drainWaiters.add(f);
    return () => this.#drainWaiters.delete(f);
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

  /** Call `f` when a stop arrives (at once if it did); how to stop waiting for it. */
  onStop(f: () => void): () => void {
    if (this.#set) {
      f();
      return () => {};
    }
    this.#waiters.add(f);
    return () => this.#waiters.delete(f);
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
