/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The boards around the desk (crates/hitmeup-desktop src/desk_agent.rs,
// desk_profile.rs, desk_projects.rs, desk_settings.rs, desk_members.rs,
// desk_invite.rs, desk_you.rs, desk_appearance.rs, desk_servers.rs and
// their views): the agent DM panel and profile, all projects, a project's
// settings, the person's devices and passkeys, the appearance and the
// servers. The desk calls these methods; each board's state and view are in
// desk-<board>.ts and <board>-view.ts. Each hook says when the
// desk does (a chat opened, offline, the projects found again).

import type { ChatRow } from "@hitmeup/desktop-core/src/present.ts";
import type { Outcome } from "@hitmeup/desktop-core/src/settings.ts";
import type { Event } from "../protocol.ts";
import { agentPanel } from "./agent-view.ts";
import { appearanceView } from "./appearance-view.ts";
import type { Desk, Pane } from "./desk.ts";
import {
  type AgentDm,
  agentOffline,
  agentOfOpen,
  checkTrace,
  onAgentTrace,
  onDmDevices,
  onDmView,
  refreshAgent,
  resyncAgent,
  watchAgent,
} from "./desk-agent.ts";
import { AppearanceState, appearanceKept, apply } from "./desk-appearance.ts";
import { onInvited, onMemberActed } from "./desk-members.ts";
import {
  onProfileDevices,
  onProfileView,
  type ProfileState,
  profileOffline,
  refreshProfile,
  resyncProfile,
  showProfile,
} from "./desk-profile.ts";
import {
  onJoined,
  openJoined,
  ProjectsState,
  reconcileBoard,
  showProjects,
} from "./desk-projects.ts";
import { caRefused, ServersState, showServers } from "./desk-servers.ts";
import {
  onSaved,
  onSettings,
  openSettings,
  refreshSettings,
  retainSettings,
  type SettingsState,
  showSettings,
} from "./desk-settings.ts";
import { onYou, onYouActed, refreshYou, resyncYou, showYou, YouState } from "./desk-you.ts";
import { profileView } from "./profile-view.ts";
import { projectsView } from "./projects-view.ts";
import { serversView } from "./servers-view.ts";
import { settingsView } from "./settings-view.ts";
import { youView } from "./you-view.ts";

/**
 * The appearance and favorites this device's files hold, and who to tell
 * when a desk's keep changes them (Root: the desk shown, if it is another).
 */
export type Kept = {
  appearance: string;
  favorites: string[];
  changed?: (by: Desk) => void;
};

export class BoardsState {
  /** The favorites kept on this device (project ids). */
  favorites = new Set<string>();
  /**
   * What this device's files hold (as read, then each appearance and star
   * kept, in the order asked): one for the window (Root gives it to every
   * desk), so a desk that replaces this one starts with it, as the Rust app
   * reads the files again, and an answer that comes after the replacing is
   * still counted. A star not kept stays with the desk that made it.
   */
  kept: Kept = { appearance: "dark", favorites: [] };
  /** Dark, light or as the system is, and why it was not kept. */
  readonly appearance = new AppearanceState();
  /** Settings › Servers: the CA file field and why a file was not used. */
  readonly servers = new ServersState();
  /** "You": the account's devices and passkeys. */
  readonly you = new YouState();
  /** A project's settings, once shown (kept while its project is listed). */
  settings: SettingsState | undefined;
  /** Other projects' settings with a save on its way or not read back (their answers still reach them). */
  readonly settingsAside = new Map<string, SettingsState>();
  /** All projects: the search, the order, the forms. */
  readonly projects = new ProjectsState();
  /** The open DM with an agent (its panel). */
  agent: AgentDm | undefined;
  /** An agent's profile, once shown. */
  profile: ProfileState | undefined;
  /** The Resumes on their way (project and agent → the action's generation), whatever DM is open. */
  readonly resumes = new Map<string, number>();
  /** Resumes a reconnect came across: the agent's view is read again after their read. */
  readonly rereadAfterResume = new Set<string>();

  constructor(readonly d: Desk) {}

  setFavorites(ids: string[]): void {
    this.favorites = new Set(ids);
    // What the network process read: the file's.
    this.kept.favorites = [...ids];
  }

  /** The appearance the network process read: applied now, the system followed when so. */
  setAppearance(value: string): void {
    this.appearance.set(value);
    this.kept.appearance = value;
    this.appearance.watch(this.d);
    apply(this.d);
  }

  /** The network process kept the appearance chosen, or says why not (its `appearance_kept`). */
  appearanceKept(why: string | undefined): void {
    appearanceKept(this.d, why);
  }

  /** Settings › Servers: the root could not use the CA file (why); `kept`: saved for the next start. */
  caRefused(why: string, kept?: { saved: string | undefined }): void {
    this.caWhy = why;
    caRefused(this.d, why, kept);
  }

  /** Why Settings › Servers did not take the last CA file, as the root said it. */
  caWhy: string | undefined;

  /** Every 15 s (the desk's refresh): what failed to read is read again; a shown profile and agent panel are read again. */
  tick(): void {
    const d = this.d;
    refreshSettings(d);
    refreshYou(d);
    if (d.pane.pane === "profile") refreshProfile(d);
    refreshAgent(d);
  }

  /** Offline: what the profile shows is last known until read again. */
  offline(): void {
    profileOffline(this.d);
    agentOffline(this.d);
  }

  /** The project the settings show, if they are shown. */
  settingsProject(): string | undefined {
    return this.settings?.project;
  }

  /** Chat `row` was opened: a DM with an agent gets its panel. */
  watchAgent(row: ChatRow): void {
    watchAgent(this.d, row);
  }

  /** An event for these boards (the desk takes its own part first). */
  onEvent(e: Event): void {
    const d = this.d;
    switch (e.e) {
      // Found again (a reconnect): what was read is read again.
      // (A Resume waits on: finding the projects again reconnects the event stream, not the commands,
      // so its action still runs and its read still comes.)
      case "projects":
        // Every Resume on its way, whatever DM is open: its view is read again after its read.
        for (const k of this.resumes.keys()) this.rereadAfterResume.add(k);
        resyncAgent(d);
        resyncProfile(d);
        retainSettings(d);
        resyncYou(d);
        openJoined(d);
        reconcileBoard(d);
        break;
      // Connected again: what offline hid (the devices, a read answered meanwhile) is read again now.
      case "connection":
        if (e.offline === undefined) {
          // (A read on its way is not superseded: it may be an action's own read-back, and the
          // network side holds a target that just failed; the refresh reads it again after.)
          if (d.pane.pane === "profile") refreshProfile(d);
          refreshAgent(d);
        }
        break;
      // A new message of the viewer in the open agent DM is its new subject.
      case "changed":
        checkTrace(d);
        break;
      case "trace":
        onAgentTrace(d, e.message, e.generation, e.trace);
        break;
      // Each of the profile and the DM panel takes only its own newest read.
      case "agent_devices":
        onProfileDevices(d, e.project, e.agent, e.generation, e.devices);
        onDmDevices(d, e.project, e.agent, e.generation, e.devices);
        break;
      case "agent":
        onProfileView(d, e.project, e.agent, e.generation, e.view);
        onDmView(d, e.project, e.agent, e.generation, e.view);
        break;
      case "project_joined":
        onJoined(d, e.result, e.uncertain);
        break;
      case "settings":
        onSettings(d, e.project, e.generation, e.result);
        break;
      case "settings_saved":
        onSaved(
          d,
          e.project,
          e.generation,
          e.retention as Outcome | undefined,
          e.style as Outcome | undefined,
        );
        break;
      case "invited":
        onInvited(d, e.project, e.generation, e.result);
        break;
      case "member_acted":
        onMemberActed(d, e.project, e.generation, e.result);
        break;
      case "you":
        onYou(d, e.generation, e.result);
        break;
      case "you_acted":
        onYouActed(d, e.generation, e.result);
        break;
      default:
        break;
    }
  }

  /** The title and body of pane `p` when it is one of these boards. */
  view(p: Pane): [string, HTMLElement[]] | undefined {
    const d = this.d;
    if (p.pane === "appearance") return ["Appearance", appearanceView(d)];
    if (p.pane === "servers") return ["Servers", serversView(d)];
    if (p.pane === "you") return ["You", youView(d)];
    if (p.pane === "projects") return ["All projects", projectsView(d)];
    if (p.pane === "profile") return ["Profile", profileView(d)];
    if (p.pane === "settings") {
      const name = d.projects.find(([id]) => id === this.settings?.project)?.[1] ?? "";
      return [`Settings · ${name}`, settingsView(d)];
    }
    return undefined;
  }

  /** The agent DM panel beside the transcript, if the open chat has one. */
  panel(): HTMLElement | undefined {
    return agentPanel(this.d);
  }

  /** The window is narrow (1000px or less), where the stylesheet draws the agent panel as a strip. */
  narrow(): boolean {
    const q = this.d.doc.defaultView?.matchMedia?.("(max-width: 1000px)");
    // The window crossing the width redraws the desk, so what is covered and focused follows the layout.
    if (q !== undefined && this.unwatchWidth === undefined) {
      const redraw = () => this.d.notify();
      q.addEventListener?.("change", redraw);
      this.unwatchWidth = () => q.removeEventListener?.("change", redraw);
    }
    return q?.matches === true;
  }

  /** The agent panel is opened over the transcript (a narrow window, as the stylesheet draws it). */
  panelCovers(): boolean {
    return this.narrow() && this.agent?.panelOpen === true && agentOfOpen(this.d) !== undefined;
  }

  /** How to stop redrawing on the window's width. */
  private unwatchWidth: (() => void) | undefined;

  /** Open a board from the rail or the sidebar: `projects`, `you`, `servers`, the current project's `settings`. */
  show(pane: "projects" | "you" | "servers" | "settings"): void {
    const d = this.d;
    if (pane === "servers") showServers(d);
    else if (pane === "you") showYou(d);
    else if (pane === "settings") openSettings(d);
    else showProjects(d);
  }

  /** Open project `project`'s settings at a section (an empty group's Invite and Make an agent). */
  openSettings(project: string, section: "invites" | "agents"): void {
    showSettings(this.d, project, section);
  }

  /** Open agent `agent`'s profile in project `project` (Settings › Agents). */
  openProfile(project: string, agent: string): void {
    showProfile(this.d, project, agent);
  }

  /** The desk is closed: what outlives it (the system's theme change) lets it go. */
  close(): void {
    this.appearance.close();
    this.unwatchWidth?.();
    this.projects.stopWatchingClicks?.();
  }
}
