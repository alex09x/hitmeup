/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The loop of one `/v1/stream` socket (hitmeup-server routes/stream_loop.rs):
// control frames, wake signals, heartbeats, and handing pages of frames to
// the client. Every frame is rendered right before it is handed out, under
// the current membership and the read ACL; a page read from the log is only
// a plan. The credential is checked before EVERY frame, on every
// credential-change signal and every RECHECK_MS. A credential that ended
// gives `auth.invalid`; a failure to check it gives the real error. Both
// close the stream.

import { ApiError } from "@hitmeup/proto";
import { releaseLapsedLeases } from "@hitmeup/store/src/project/lease-ops.ts";
import type { ServerWebSocket } from "bun";
import { type Actor, actorLive } from "./actor.ts";
import { toApi } from "./errors.ts";
import { notify, subscribe } from "./hub.ts";
import { type Cursor, encode, type Planned, pinStarts, poll, render } from "./messaging/stream.ts";
import { copySubs, newSubs, type Subs } from "./messaging/stream-frames.ts";
import { getProjectDb } from "./projects.ts";
import { type AppState, now as stNow } from "./state.ts";
import { applyControl, subscriptionNames } from "./stream-subs.ts";

/** Heartbeat period. */
const HEARTBEAT_MS = 15_000;
/** The credential is checked at least this often, even on an idle stream. */
const RECHECK_MS = 5_000;

/** What a socket carries from its upgrade. */
export interface StreamData {
  st: AppState;
  who: Actor;
  cursor: Cursor;
  /** Set on open: the socket's loop. */
  loop?: StreamLoop;
}

/** `{"type": "error", "error": {code, message, hint, …}}`. */
export const errorFrame = (e: unknown) => ({ type: "error", error: toApi(e).toJSON().error });

interface StreamLoop {
  message(text: string): void;
  close(): void;
}

/** Start the loop of an opened socket. */
export function openLoop(ws: ServerWebSocket<StreamData>): StreamLoop {
  const { st, who } = ws.data;
  let cursor: Cursor = { ...ws.data.cursor };
  let subs: Subs = newSubs();
  const inbox: string[] = [];
  let [repoll, recheck, busy, closed] = [false, false, false, false];
  const send = (v: unknown) => {
    // Bun returns 0 when the socket is closed; a slow client is closed at the backpressure limit.
    if (closed || ws.send(JSON.stringify(v)) === 0) stop();
  };
  /** Null while the credential holds; else the frame to close with. */
  const gate = () => {
    try {
      if (actorLive(st, who, stNow(st))) return null;
      return errorFrame(
        ApiError.authInvalid().withHint(
          "The device or session behind this stream ended. Sign in again.",
        ),
      );
    } catch (e) {
      // Not evidence of revocation: report the failure itself.
      return errorFrame(e);
    }
  };
  const fail = (frame: unknown) => {
    send(frame);
    stop();
  };
  const control = (text: string) => {
    const g = gate();
    if (g !== null) return fail(g);
    let frame: unknown = null;
    try {
      frame = JSON.parse(text);
    } catch {}
    const s = copySubs(subs);
    const c = { ...cursor };
    try {
      applyControl(st, who, s, frame);
      pinStarts(st, who, s, c);
    } catch (e) {
      return send(errorFrame(e));
    }
    [subs, cursor] = [s, c];
    send({ type: "subscribed", subscriptions: subscriptionNames(subs) });
    repoll = true;
  };
  /** An agent's stream gives back lapsed leases of its project: each is a durable `delivery.available` event. */
  const releaseLeases = () => {
    if (who.kind !== "agent") return true;
    const pid = who.agent.project_id;
    try {
      if (releaseLapsedLeases(getProjectDb(st.projects, pid), stNow(st)) > 0) {
        notify(st.hub, pid);
        repoll = true;
      }
      return true;
    } catch (e) {
      // A failed sweep is not an idle watch: the error frame, then the stream ends.
      fail(errorFrame(e));
      return false;
    }
  };
  /** Check the credential, then render `p` as of now: the frame, null to skip it, or false when the stream stopped. */
  const checked = (p: Planned) => {
    const g = gate();
    if (g !== null) {
      fail(g);
      return false;
    }
    return render(st, who, subs, p, stNow(st));
  };
  const handOff = async () => {
    const page = poll(st, who, subs, cursor);
    for (const p of page.planned) {
      if (closed) return;
      let f = checked(p);
      // Tests: a slow client before a frame that goes out; then every check again, right before the send.
      if (f !== null && f !== false && st.streamFrameDelayMs > 0) {
        await Bun.sleep(st.streamFrameDelayMs);
        f = closed ? false : checked(p);
      }
      if (f === false) return;
      if (f !== null) send(f);
    }
    if (page.more) repoll = true;
  };
  const step = async () => {
    while (!closed && (inbox.length > 0 || recheck || repoll)) {
      const text = inbox.shift();
      if (text !== undefined) {
        control(text);
        continue;
      }
      if (recheck) {
        recheck = false;
        const g = gate();
        if (g !== null) return fail(g);
        if (!releaseLeases()) return;
        continue;
      }
      repoll = false;
      try {
        await handOff();
      } catch (e) {
        return fail(errorFrame(e));
      }
      // Drain a backlog page by page, still taking control frames and signals in between.
      if (repoll) await Bun.sleep(0);
    }
  };
  const schedule = () => {
    if (busy || closed) return;
    busy = true;
    setTimeout(() => {
      step().finally(() => {
        busy = false;
        if (!closed && (inbox.length > 0 || recheck || repoll)) schedule();
      });
    }, 0);
  };
  // An empty signal is a credential change (it may also have given leases back: look again).
  const offHub = subscribe(st.hub, (project) => {
    if (project === "") recheck = true;
    repoll = true;
    schedule();
  });
  // A test's clock jumped: leases may have run out now.
  const offClock = st.clock.onMove(() => {
    recheck = true;
    schedule();
  });
  const beat = setInterval(() => send({ type: "heartbeat", cursor: encode(cursor) }), HEARTBEAT_MS);
  const check = setInterval(() => {
    recheck = true;
    schedule();
  }, RECHECK_MS);
  function stop() {
    if (closed) return;
    closed = true;
    offHub();
    offClock();
    clearInterval(beat);
    clearInterval(check);
    try {
      ws.close();
    } catch {}
  }
  return {
    message(text) {
      inbox.push(text);
      schedule();
    },
    close: stop,
  };
}

/** The WebSocket handlers of `Bun.serve`. */
export const websocket = {
  // A client that doesn't take its frames is dropped, not buffered without end.
  backpressureLimit: 4 * 1024 * 1024,
  closeOnBackpressureLimit: true,
  idleTimeout: 0,
  open(ws: ServerWebSocket<StreamData>) {
    ws.data.loop = openLoop(ws);
  },
  message(ws: ServerWebSocket<StreamData>, m: string | Buffer) {
    // Only text frames are control frames; others are ignored.
    if (typeof m === "string") ws.data.loop?.message(m);
  },
  close(ws: ServerWebSocket<StreamData>) {
    ws.data.loop?.close();
  },
};
