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
import { type Cmd, type Event, no, ok } from "../protocol.ts";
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
      case "board":
        void admin.webLink(net.client, c.next).then(
          (r) => net.send({ e: "board", result: ok(String((r as { url: unknown }).url)) }),
          (e) => net.send({ e: "board", result: no(said(net, e)) }),
        );
        return;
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
