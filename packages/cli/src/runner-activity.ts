/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Client } from "@hitmeup/client";
import type { usage } from "@hitmeup/proto";
import { signedIn } from "./host-lease.ts";
import { at } from "./json.ts";
import type { Runner } from "./runner.ts";
import * as kept from "./runner-state.ts";

/** Report the agent's activity in order, apart from the Run; the first report is the route. */
export function poster(r: Runner, k: kept.Kept, route: unknown) {
  const path = `${r.project}/${kept.runKind(k)}/${kept.keptId(k)}/activity`;
  const fence = at(k.handoff.run, "fence");
  // A lead Run and a plan lead round have no activity list on the server:
  // nothing is sent for them.
  const silent = kept.isLead(k) || kept.isPlanLead(k);
  const queue: Record<string, unknown>[] = route === undefined || silent ? [] : [{ fence, route }];
  let refused: string | undefined;
  let wake = () => {};
  let closed = false;
  const task = (async () => {
    for (;;) {
      const body = queue.shift();
      if (body === undefined) {
        if (closed) return refused;
        await new Promise<void>((r) => {
          wake = r;
        });
        continue;
      }
      // The session may expire between two claim renewals (every third of a
      // lease, while it is renewed only 2 minutes before its end): renew it
      // when due, so a batch is not refused for an old token and lost.
      await signedIn(r.env, r.own).catch(() => {});
      const c: Client = r.own.client;
      const sent = await Promise.race([
        c.call("POST", path, { body }).then(
          () => "ok",
          (e: Error) => e.message,
        ),
        Bun.sleep(5000).then(() => "no answer in 5 s"),
      ]);
      if (sent !== "ok") refused ??= sent;
    }
  })();
  return {
    send: (source: unknown, entries: unknown[]) => {
      if (silent) return;
      queue.push(source !== undefined ? { fence, source, entries } : { fence, entries });
      wake();
    },
    /** The usage an ACP session reports (the Run's total so far). */
    usage: (u: usage.Usage) => {
      if (silent) return;
      queue.push({ fence, usage: u });
      wake();
    },
    close: () => {
      closed = true;
      wake();
      return task;
    },
  };
}
