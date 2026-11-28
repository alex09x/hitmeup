/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Following the stream (crates/hitmeup-desktop src/bridge_stream.rs). Before
// every connect the projects are found again (`/v1/me`): a project joined
// meanwhile is followed and listed, one whose grant ended leaves nothing
// behind. A failure is typed: `auth.*` asks to sign in again, a local
// configuration error stops, anything else waits the backoff or the server's
// longer wait; starting offline only waits too. Frames mark what to load;
// nothing here waits for a load.

import type { Change } from "@hitmeup/desktop-core";
import { afterError, follow, reconnectDelay } from "@hitmeup/desktop-core/src/follow.ts";
import type { Net, Target } from "./net.ts";

/** The longest silence on a connection (ms). */
const IDLE_MS = 30_000;

const sleep = (ms: number, stop: AbortSignal) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    stop.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
  });

/** After failure number `failures` (`e`, while `what`): how long to wait (ms), or undefined to stop. */
function wait(net: Net, e: unknown, failures: number, what: string): number | undefined {
  const next = afterError(e, failures);
  if (next.kind === "sign_in") {
    net.send({ e: "sign_in", why: next.why });
    return undefined;
  }
  if (next.kind === "stop") {
    net.send({ e: "status", line: `stopped: ${next.why}` });
    return undefined;
  }
  net.send({
    e: "status",
    line: `${what}: ${(e as Error).message} (again in ${Math.floor(next.ms / 1000)} s)`,
  });
  return next.ms;
}

/** The projects now: Live and the window keep only them. */
async function discover(net: Net): Promise<string[]> {
  const me = await net.client.me();
  const projects: [string, string][] = me.projects.map((p) => [p.id, p.name]);
  const ids = projects.map((p) => p[0]);
  net.live.retainProjects(ids);
  const open = net.open();
  if (open !== undefined && !ids.includes((open.key as [string, string])[0]))
    net.setOpen(undefined);
  net.epoch += 1;
  net.send({ e: "projects", projects });
  return ids;
}

/** A cut inbox is loaded again as its work goes: what waited on the server comes in. */
function refill(net: Net): void {
  if (net.live.forYouMore) net.mark(["inbox"]);
}

function onChange(net: Net, ids: string[], connected: { yes: boolean }, c: Change): void {
  const lists = (): Target[] => ids.map((p) => ["list", p]);
  switch (c.kind) {
    case "subscribed":
      connected.yes = true;
      return;
    case "resync":
      net.send({ e: "status", line: "connected" });
      net.send({ e: "connection" });
      net.mark(["inbox"], ["open"], ...lists(), ...ids.map((p): Target => ["members", p]));
      net.changed();
      return;
    case "chat":
    case "activity":
      net.changed();
      net.mark(["list", c.kind === "chat" ? c.chat[0] : c.project]);
      return;
    // An edit or a deletion, by its identity.
    case "mutated":
      net.send({ e: "message_changed", project: c.project, message: c.message });
      return;
    // For you changed too (work in a loaded chat): refill a cut inbox here as well.
    case "both":
      net.changed();
      net.mark(["list", c.chat[0]]);
      refill(net);
      return;
    // Work in a chat that is not open; work in a project not followed yet means finding the projects again.
    case "for_you":
      net.changed();
      if (net.live.forYou().some((f) => !ids.includes(f.project_id))) net.rediscover.notifyOne();
      net.mark(...lists());
      refill(net);
      return;
    default:
      return;
  }
}

/** Offline after a failure: the window is told until when, then this waits `ms`, or less if the person asks to try now. */
async function offline(net: Net, ms: number, why: string): Promise<void> {
  net.send({ e: "connection", offline: { until: net.now() + ms, why } });
  const stop = new AbortController();
  const close = () => stop.abort();
  net.closed.signal.addEventListener("abort", close, { once: true });
  await Promise.race([sleep(ms, stop.signal), net.retryNow.notified(stop.signal)]);
  stop.abort();
  net.closed.signal.removeEventListener("abort", close);
}

/** Find the projects, follow them, reconnect; until signed out, stopped or closed. */
export async function stream(net: Net): Promise<void> {
  let failures = 0;
  while (!net.closed.signal.aborted) {
    let ids: string[];
    try {
      ids = await discover(net);
    } catch (e) {
      failures += 1;
      const d = wait(net, e, failures, "offline");
      if (d === undefined) return;
      await offline(net, d, (e as Error).message);
      continue;
    }
    const subs = ["inbox", ...ids.map((p) => `project:${p}`)];
    const connected = { yes: false };
    const stop = new AbortController();
    const onClose = () => stop.abort();
    net.closed.signal.addEventListener("abort", onClose, { once: true });
    // The projects changed: connect again with the new ones.
    void net.rediscover.notified(stop.signal).then((yes) => yes && stop.abort());
    let err: unknown;
    try {
      await follow(
        net.client,
        net.live,
        subs,
        IDLE_MS,
        (c: Change) => onChange(net, ids, connected, c),
        stop.signal,
      );
    } catch (e) {
      err = e;
    }
    stop.abort();
    net.closed.signal.removeEventListener("abort", onClose);
    if (net.closed.signal.aborted) return;
    if (connected.yes) failures = 0;
    if (err === undefined) await sleep(reconnectDelay(0), net.closed.signal);
    else {
      failures += 1;
      const d = wait(net, err, failures, "reconnecting");
      if (d === undefined) return;
      await offline(net, d, (err as Error).message);
    }
  }
}
