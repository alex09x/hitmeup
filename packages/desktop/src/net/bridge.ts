/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desk's network side (crates/hitmeup-desktop src/bridge.rs). The window
// talks to it only through Cmd and Event; no command waits behind another's
// request. The outbox has its own task (outbox-task.ts): a message is kept, or
// refused with why, at once. The stream (stream.ts) finds the projects again
// before every connect, follows them, and only marks what to load again. One
// refresher (net.ts) loads what was marked, each thing once however many
// frames marked it, never holding up a reconnect.

import { admin, messages } from "@hitmeup/client";
import { Live, session } from "@hitmeup/desktop-core";
import { type BoardLink, type Cmd, type Event, no, ok } from "../protocol.ts";
import { handleAgent } from "./agent.ts";
import { load, loadOpen } from "./load.ts";
import { handleGroups, handleMenu } from "./menu.ts";
import { Net, TUNING, type Tuning } from "./net.ts";
import { OutboxTask } from "./outbox-task.ts";
import { handleProjects } from "./projects.ts";
import { said } from "./said.ts";
import { handleSettings } from "./settings.ts";
import { stream } from "./stream.ts";
import { handleUpload } from "./upload.ts";

export type BridgeOptions = { tuning?: Tuning; now?: () => number };

/** A desk's network side: commands in, events out, until closed. */
export class Bridge {
  readonly net: Net;
  private readonly outbox: OutboxTask;
  /** Board links asked (the newest is the only one answered). */
  private boardAsked = 0;

  constructor(
    s: session.Session,
    dir: string,
    events: (e: Event) => void,
    options: BridgeOptions = {},
  ) {
    const client = session.clientOf(s);
    this.net = new Net(client, options.tuning ?? TUNING, new Live(), events, options.now);
    // The outbox first: it works offline.
    this.outbox = new OutboxTask(this.net, dir, {
      server: s.server,
      device: s.device_id,
      me: s.username,
    });
    void this.outbox.start();
    void this.net.refresher((t) => load(this.net, t));
    void stream(this.net);
  }

  /** What the window asks. */
  handle(c: Cmd): void {
    const net = this.net;
    switch (c.c) {
      case "open":
        net.setOpen(c.row);
        void loadOpen(net);
        return;
      case "send":
      case "outbox":
        this.outbox.command(c);
        return;
      case "trace":
      case "agent_devices":
      case "agent":
      case "agent_act":
        void handleAgent(net, c);
        return;
      case "new_project":
      case "join_invite":
        void handleProjects(net, c);
        return;
      case "settings":
      case "save_settings":
      case "invite":
      case "you":
      case "you_act":
      case "member_act":
      case "create_agent":
        handleSettings(net, c);
        return;
      // One permit is kept: a click just before the stream waits is not lost.
      case "retry_now":
        net.retryNow.notifyOne();
        return;
      case "upload":
      case "cancel_upload":
        handleUpload(net, c);
        return;
      case "pin":
      case "results":
        handleMenu(net, c);
        return;
      case "group":
      case "group_add":
        handleGroups(net, c);
        return;
      case "board": {
        // Only the newest Board asked is answered: an earlier one's link, come late, would open a
        // board the person no longer asked for (another project's).
        this.boardAsked += 1;
        const mine = this.boardAsked;
        void admin.webLink(net.client, c.next).then(
          (r) => {
            if (mine !== this.boardAsked) return;
            const url = (r as { url?: unknown } | null)?.url;
            // An answer without a link is a failure, never a link of nothing.
            if (typeof url !== "string" || url.trim() === "") {
              net.send({ e: "board_link", result: no("The server gave no board link.") });
              return;
            }
            // The server and CA of the client that asked for the link.
            const link: BoardLink = { url, server: net.client.server };
            // The very CA the client read and trusts (never the file read again: it may change).
            const ca = net.client.ca;
            if (ca !== undefined) link.ca = new TextDecoder().decode(ca.pem);
            net.send({ e: "board_link", result: ok(link) });
          },
          (e) => {
            // An earlier Board's failure says nothing, not even a sign-in to ask (a newer one may
            // have worked since).
            if (mine !== this.boardAsked) return;
            // said() still asks for a new sign-in when that is why; the page is told a fixed
            // why of its own, never the server's words (they could carry the link).
            said(net, e);
            net.send({ e: "board_link", result: no("The server did not give a board link.") });
          },
        );
        return;
      }
      case "ack":
        void messages
          .delivery(net.client, c.project, c.message, "ack")
          .catch((e) => net.failed("done for me", e));
        return;
    }
  }

  /** The window is gone: every task stops, the outbox's lock goes. */
  close(): void {
    this.net.close();
    this.outbox.close();
  }
}
