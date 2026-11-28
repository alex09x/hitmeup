/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The first run's network side (crates/hitmeup-desktop src/signin_net.rs): a
// device code of kind `desktop` from the server, then the wait for its
// approval in the browser. One attempt at a time: each has a number, every
// event names its attempt, a new attempt or a cancel stops the one before,
// and an attempt saves its session only while it is still the current one
// (the save puts its file in place in the same step as that check).

import { session } from "@hitmeup/desktop-core";
import type { SignInCmd, SignInEvent } from "../protocol.ts";

type Session = session.Session;

export class SignInNet {
  /** Which attempt may save: moved on by a new attempt or a cancel. */
  readonly attempts = new session.Attempts();
  /** The session the last attempt saved (for the desk that follows). */
  signedIn: Session | undefined;
  private stop = new AbortController();

  constructor(
    private readonly dir: string,
    private readonly device: string,
    private readonly emit: (e: SignInEvent) => void,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
    private readonly now: () => number = Date.now,
  ) {}

  handle(cmd: SignInCmd): void {
    this.stop.abort();
    this.stop = new AbortController();
    if (cmd.c === "cancel") {
      this.attempts.next();
      return;
    }
    // The window numbers the attempts; this side follows its number.
    while (this.attempts.current() < cmd.attempt) this.attempts.next();
    void this.attempt(cmd.attempt, cmd.origin, cmd.ca_file, this.stop.signal);
  }

  /** The window is gone: nothing more may be saved. */
  close(): void {
    this.stop.abort();
    this.attempts.next();
  }

  /** One attempt, until approved, failed, or no longer current. */
  private async attempt(
    n: number,
    origin: string,
    ca: string | undefined,
    stop: AbortSignal,
  ): Promise<void> {
    const mine = () => !stop.aborted && this.attempts.current() === n;
    const send = (e: SignInEvent) => {
      if (mine()) this.emit(e);
    };
    let pending: session.Pending;
    try {
      pending = await session.begin(origin, this.device, ca);
    } catch (e) {
      return send({ e: "failed", attempt: n, why: (e as Error).message });
    }
    send({
      e: "code",
      attempt: n,
      user_code: pending.userCode,
      url: pending.verificationUrl,
      expires_at: this.now() + pending.expiresInS * 1000,
    });
    // An abandoned attempt stops waiting at its next poll.
    const sleep = async (ms: number) => {
      if (stop.aborted) throw new Error("given up");
      await this.sleep(ms);
      if (stop.aborted) throw new Error("given up");
    };
    try {
      const s = await pending.completeIf(this.dir, sleep, this.attempts, n);
      if (s === undefined || !mine()) return;
      this.signedIn = s;
      const who = { server: s.server, username: s.username, device_id: s.device_id };
      send({
        e: "done",
        attempt: n,
        who: s.ca_file === undefined ? who : { ...who, ca_file: s.ca_file },
      });
    } catch (e) {
      send({ e: "failed", attempt: n, why: (e as Error).message });
    }
  }
}
