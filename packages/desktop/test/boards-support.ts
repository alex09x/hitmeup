/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shared by the boards' tests (Settings, Projects, the agent panes): a desk
// whose starter records what the boards ask of the network process (the
// appearance kept, the stars) and answers as the test says.

import type { Res, Who } from "../src/protocol.ts";
import type { Starter } from "../src/ui/starter.ts";
import { type Rig, rig } from "./support.ts";

/** A starter that records the appearance kept and the stars, and answers stars as told. */
export class FakeStarter {
  kept: string[] = [];
  stars: [string, boolean][] = [];
  /** The favorites the next star answers with (or why not). */
  starAnswer: Res<string[]> = { ok: true, value: [] };
  staged: (string | undefined)[] = [];
  stageAnswer: Res<Who> = { ok: false, why: "not staged" };

  /** What the next appearance kept answers. */
  keptAnswer: Res<null> = { ok: true, value: null };

  async keepAppearance(value: string): Promise<Res<null>> {
    this.kept.push(value);
    return this.keptAnswer;
  }

  async star(project: string, on: boolean): Promise<Res<string[]>> {
    this.stars.push([project, on]);
    return this.starAnswer;
  }

  async stageCa(path: string | undefined) {
    this.staged.push(path);
    return { result: this.stageAnswer, commit: async () => this.stageAnswer };
  }
}

/** `r`'s desk asks `fake` what it asks its starter. */
export function withStarter(r: Rig, fake = new FakeStarter()): FakeStarter {
  // The desk keeps the starter it was made with; a test swaps it in.
  Object.assign(r.desk, { starter: fake as unknown as Starter });
  return fake;
}

/** A desk for `alex` with project P (`shop`) listing `chats`, and a recording starter. */
export function boardsRig(chats: unknown[] = []): [Rig, FakeStarter] {
  const r = rig(chats);
  return [r, withStarter(r)];
}
