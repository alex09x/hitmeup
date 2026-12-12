/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Stop of a worker's lane (host-stop.ts, laneStop): the worker's drain
// hands over a Runner lane's Run, preserves a Queue pass and stops a chat
// answer, each at once; SIGINT and SIGTERM still stop every lane at once, as a
// stop, never as a handover; a lane that ended no longer follows the worker.

import { describe, expect, test } from "bun:test";
import { laneStop, Stop } from "../src/host-stop.ts";
import { laneDrainOf } from "../src/worker-lane-drain.ts";

const state = (s: Stop) => ({
  draining: s.isDraining,
  handingOver: s.isHandingOver,
  preserving: s.isPreserving,
  stopped: s.isSet,
});

describe("a lane's Stop under the worker's drain", () => {
  test("a Runner lane hands over, a Queue lane preserves, a chat lane stops", () => {
    const worker = new Stop(false);
    const [build] = laneStop(worker, laneDrainOf("build"));
    const [review] = laneStop(worker, laneDrainOf("review"));
    const [shape] = laneStop(worker, laneDrainOf("shape"));
    const [queue] = laneStop(worker, laneDrainOf("queue"));
    const [chat] = laneStop(worker, laneDrainOf("chat"));
    expect(state(build)).toEqual({
      draining: false,
      handingOver: false,
      preserving: false,
      stopped: false,
    });
    worker.drain();
    for (const s of [build, review, shape])
      expect(state(s)).toEqual({
        draining: true,
        handingOver: true,
        preserving: false,
        stopped: false,
      });
    expect(state(queue)).toEqual({
      draining: true,
      handingOver: false,
      preserving: true,
      stopped: false,
    });
    expect(state(chat)).toEqual({
      draining: true,
      handingOver: false,
      preserving: false,
      stopped: true,
    });
  });

  test("a lane made while the worker drains is handed over at once", async () => {
    const worker = new Stop(false);
    worker.drain();
    const [lane] = laneStop(worker, "handover");
    expect(lane.isHandingOver).toBe(true);
    await lane.handingOver();
  });

  test("a lane that ended no longer follows the worker", () => {
    const worker = new Stop(false);
    const [lane, unlink] = laneStop(worker, "handover");
    unlink();
    worker.drain();
    worker.trigger();
    expect(state(lane)).toEqual({
      draining: false,
      handingOver: false,
      preserving: false,
      stopped: false,
    });
  });
});

describe("SIGINT and SIGTERM still stop the worker's lanes at once", () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(signal, () => {
      using worker = new Stop(true);
      const lanes = ["build", "review", "queue", "chat"].map((r) =>
        laneStop(worker, laneDrainOf(r)),
      );
      process.emit(signal);
      expect(worker.isSet).toBe(true);
      for (const [lane, unlink] of lanes) {
        // A stop, not a drain: nothing is handed over or preserved, the agents' groups are killed.
        expect(state(lane)).toEqual({
          draining: false,
          handingOver: false,
          preserving: false,
          stopped: true,
        });
        unlink();
      }
    });
  }
});
