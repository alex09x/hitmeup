/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desk's other boards (crates/hitmeup-desktop src/desk_agent.rs,
// desk_profile.rs, desk_projects.rs, desk_settings.rs, desk_members.rs,
// desk_invite.rs, desk_you.rs, desk_appearance.rs, desk_servers.rs and
// their views): the agent DM panel, the agent profile, the Projects board,
// a project's settings, the person's devices and passkeys, the appearance
// and Settings › Servers. The desk talks to them only through this class:
// it hands each event over, asks each pane's view, and tells them what the
// desk does (a chat opened, offline, the projects found again).

import type { ChatRow } from "@hitmeup/desktop-core/src/present.ts";
import type { Event } from "../protocol.ts";
import { appearanceView } from "./appearance-view.ts";
import type { Desk, Pane } from "./desk.ts";
import { AppearanceState, appearanceKept, apply } from "./desk-appearance.ts";
import { caRefused, ServersState, showServers } from "./desk-servers.ts";
import { onYou, onYouActed, refreshYou, resyncYou, showYou, YouState } from "./desk-you.ts";
import { serversView } from "./servers-view.ts";
import { youView } from "./you-view.ts";

export class BoardsState {
  /** The favorites kept on this device (project ids). */
  favorites = new Set<string>();
  /** Dark, light or as the system is, and why it was not kept. */
  readonly appearance = new AppearanceState();
  /** Settings › Servers: the CA file field and why a file was not used. */
  readonly servers = new ServersState();
  /** "You": the account's devices and passkeys. */
  readonly you = new YouState();

  constructor(readonly d: Desk) {}

  setFavorites(ids: string[]): void {
    this.favorites = new Set(ids);
  }

  /** The appearance the network process read: applied now, the system followed when so. */
  setAppearance(value: string): void {
    this.appearance.set(value);
    this.appearance.watch(this.d);
    apply(this.d);
  }

  /** The network process kept the appearance chosen, or says why not (its `appearance_kept`). */
  appearanceKept(why: string | undefined): void {
    appearanceKept(this.d, why);
  }

  /** Settings › Servers: the root could not use the CA file (why). */
  caRefused(why: string): void {
    caRefused(this.d, why);
  }

  /** Every 15 s (the desk's refresh): the agent panes read again what is due. */
  tick(): void {
    refreshYou(this.d);
  }

  /** Offline: what the profile shows is last known until read again. */
  offline(): void {}

  /** The project the settings show, if they are shown. */
  settingsProject(): string | undefined {
    return undefined;
  }

  /** Chat `row` was opened: a DM with an agent gets its panel. */
  watchAgent(_row: ChatRow): void {}

  /** An event for these boards (the desk takes its own part first). */
  onEvent(e: Event): void {
    const d = this.d;
    // Found again (a reconnect): what was read is read again.
    if (e.e === "projects") resyncYou(d);
    else if (e.e === "you") onYou(d, e.generation, e.result);
    else if (e.e === "you_acted") onYouActed(d, e.generation, e.result);
  }

  /** The title and body of pane `p` when it is one of these boards. */
  view(p: Pane): [string, HTMLElement[]] | undefined {
    if (p.pane === "appearance") return ["Appearance", appearanceView(this.d)];
    if (p.pane === "servers") return ["Servers", serversView(this.d)];
    if (p.pane === "you") return ["You", youView(this.d)];
    return undefined;
  }

  /** The agent DM panel beside the transcript, if the open chat has one. */
  panel(): HTMLElement | undefined {
    return undefined;
  }

  /** Open a board from the rail or the sidebar: `projects`, `you`, `servers`, the current project's `settings`. */
  show(pane: "projects" | "you" | "servers" | "settings"): void {
    if (pane === "servers") {
      showServers(this.d);
      return;
    }
    if (pane === "you") {
      showYou(this.d);
      return;
    }
    this.d.pane = { pane };
    this.d.notify();
  }

  /** Open project `project`'s settings at a section (an empty group's Invite and Make an agent). */
  openSettings(_project: string, _section: "invites" | "agents"): void {
    this.show("settings");
  }
}
