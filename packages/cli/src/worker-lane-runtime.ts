/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { LANE_HOUR_MS, type LaneActivity, maskRegistered } from "@hitmeup/proto";
import type { OwnSession } from "./agent.ts";
import type { Reporter } from "./host-report.ts";

export class LaneRuntime {
  session: OwnSession | undefined;
  reporter: Reporter | undefined;
  why: string | undefined;
  error: string | undefined;
  #idle: number[] = [];
  #taken = new Map<string, number>();

  constructor(
    readonly device: string,
    private readonly scope: Omit<LaneActivity, "idle" | "taken" | "why">,
    private readonly now: () => number,
    private readonly sayRefusal: (why: string) => void,
  ) {}

  refusal(why: string | undefined): void {
    const safe = why === undefined ? "" : maskRegistered(why);
    const next =
      safe
        .replace(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, 200) || undefined;
    if (this.why === next) return;
    this.why = next;
    if (next !== undefined) this.sayRefusal(next);
  }

  idle(why: string | undefined): void {
    this.#idle.push(this.now());
    this.refusal(why);
  }

  taken(run: string | undefined): void {
    if (run && !this.#taken.has(run)) this.#taken.set(run, this.now());
    this.refusal(undefined);
  }

  report(now = this.now()): LaneActivity {
    this.#idle = this.#idle.filter((t) => t > now - LANE_HOUR_MS);
    for (const [id, time] of this.#taken) {
      if (time <= now - LANE_HOUR_MS) this.#taken.delete(id);
    }
    return {
      ...this.scope,
      idle: this.#idle.slice(),
      taken: [...this.#taken.values()],
      ...(this.why === undefined ? {} : { why: this.why }),
    };
  }

  async close(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    this.why = undefined;
    this.error = undefined;
    if (session !== undefined) await this.reporter?.finish(session.client);
    this.reporter = undefined;
    await session?.close().catch(() => {});
  }
}
