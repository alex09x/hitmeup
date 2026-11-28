/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The main window's state (crates/hitmeup-desktop src/desk.rs, the Main
// board): the projects, each project's sidebar, the open chat, the things for
// you, each chat's composer, and the outbox. It talks to the network only
// through its port; sending is in desk-send.ts, events in desk-events.ts,
// drawing in desk-view.ts and desk-rows.ts. Each board keeps its own state in
// a field here, as in Rust.

import type { Member } from "@hitmeup/desktop-core/src/jump.ts";
import { withReplies } from "@hitmeup/desktop-core/src/message-menu.ts";
import {
  type ChatRow,
  type MessageRow,
  messageRow,
  type Sidebar,
} from "@hitmeup/desktop-core/src/present.ts";
import { type ChatKey, type Entry, type ForYou, Live } from "@hitmeup/desktop-core/src/view.ts";
import type { Composer } from "../composer.ts";
import type { Cmd, Event, Res, Who } from "../protocol.ts";
import { AttachState, type File } from "./desk-attach.ts";
import { BoardsState } from "./desk-boards.ts";
import { onEvent } from "./desk-events.ts";
import { Follow } from "./desk-follow.ts";
import { type GroupState, refreshGroup } from "./desk-group.ts";
import type { JumpState } from "./desk-jump.ts";
import { MenuState } from "./desk-menu.ts";
import { replies, restoreReplies } from "./desk-reply.ts";
import type { ResultsView } from "./desk-results.ts";
import {
  drafts,
  type Handed,
  KEEP_WAIT_MS,
  restoreDrafts,
  restoreWaiting,
  type Waiting,
  waiting,
} from "./desk-send.ts";
import { StatesState } from "./desk-states.ts";
import { render } from "./desk-view.ts";
import type { Shell } from "./dom.ts";
import type { DeskPort, Starter } from "./starter.ts";

/** How often the open group and the agent panes are read again (ms). */
export const REFRESH_MS = 15_000;

/** A chat key as a map key. */
export const k = (key: ChatKey) => `${key[0]}\n${key[1]}`;
export const sameKey = (a: ChatKey, b: ChatKey) => a[0] === b[0] && a[1] === b[1];

/** What the main area shows. */
export type Pane =
  | { pane: "for_you" }
  | { pane: "chat"; row: ChatRow }
  /** Every unsent message of this device, whatever became of its chat. */
  | { pane: "outbox" }
  | { pane: "profile" }
  | { pane: "projects" }
  | { pane: "settings" }
  | { pane: "you" }
  | { pane: "appearance" }
  | { pane: "servers" };

/** What a desk leaves when the server asks to sign in again, or when Settings › Servers replaces it. */
export type Handoff = {
  server: string;
  username: string;
  device_id: string;
  drafts: Map<string, [ChatKey, string]>;
  /** Per chat, the message its draft answers. */
  replies: Map<string, [ChatKey, string]>;
  /** Per chat, the draft's files. */
  files: Map<string, [ChatKey, File[]]>;
  /** Submissions still waiting for the outbox's word. */
  waiting: Handed[];
};

export class Desk {
  readonly el: HTMLElement;
  live = new Live();
  projects: [string, string][] = [];
  current: string | undefined;
  sidebars = new Map<string, Sidebar>();
  pane: Pane = { pane: "for_you" };
  /** Each chat's composer: its draft, by chat. */
  composers = new Map<string, Composer>();
  /** The chat each composer writes to (a new DM's composer moves to the real DM). */
  targets = new Map<Composer, ChatRow>();
  /** Texts waiting for the outbox's word, by submission id. */
  pending = new Map<string, Waiting>();
  /** Which submission holds a chat's composer locked. */
  lockedBy = new Map<string, string>();
  /** The outbox's entries, or why sending is off. */
  outbox: Res<Entry[]> = { ok: true, value: [] };
  /** Why a chat is not loaded (or not fresh). */
  loadNotes = new Map<string, string>();
  /** What happened to a chat's last text. */
  sendNotes = new Map<string, string>();
  status = "connecting";
  signedOut = false;
  /** Each project's members. */
  members = new Map<string, Member[]>();
  /** "Jump anywhere", while open. */
  jump: JumpState | undefined;
  /** Drafts handed over from the earlier sign-in, put in their composer when it is made. */
  restored = new Map<string, [ChatKey, string]>();
  /** Why nothing is sent yet: the earlier sign-in's outbox is still to take over. */
  takeover: string | undefined;
  /** The last generation asked (unique for the desk's life). */
  readSeq = 0;
  /** The transcript's scroll, following its newest message. */
  readonly follow = new Follow();
  /** The boards of Settings, Projects, the agent DM and profile. */
  readonly boards: BoardsState;
  /** Offline until this time (ms), and why. */
  offlineUntil: number | undefined;
  offlineWhy = "";
  /** The server signed in to (said in notices), and the CA file trusted with it. */
  server = "";
  ca: string | undefined;
  /** The open group's members (adding to it). */
  group: GroupState | undefined;
  /** A message's menu, its trace and the replies being written. */
  readonly menu = new MenuState();
  /** A request's results shown from a menu. */
  results: ResultsView | undefined;
  /** Each draft's files. */
  readonly attach = new AttachState();
  /** The empty states (an empty chat, nothing for you, making an agent). */
  readonly states = new StatesState();
  /** The sidebar's Board: opening, or why it did not open. */
  boardNote: string | undefined;
  /** The computer's platform (`darwin`, `win32`, `linux`): the theme's monospace font. */
  platform = "darwin";
  /** How long a submitted text waits for the outbox's word before its composer opens again (ms). */
  keepWaitMs = KEEP_WAIT_MS;
  /** What takes the focus once drawn (an opened chat's composer). */
  focusNext: HTMLElement | undefined;
  /** Projects whose chat list is not read since the projects were found again. */
  unchecked = new Set<string>();
  /** The server no longer takes this device's sign-in (why): the root shows the first run again. */
  onSignInNeeded: (why: string) => void = () => {};
  /** Settings › Servers: the same sign-in trusting another CA file (none: the system's only). */
  onUseCa: (path: string | undefined) => void = () => {};
  /** The network side stopped before this desk ever connected (Root: a CA file just saved is said). */
  onStoppedUnstarted: (() => void) | undefined;
  /** Whether this desk has ever been connected (its first try may fail and be retried). */
  everConnected = false;
  private ticks = 0;
  private queued = false;
  private closed = false;
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(
    readonly doc: Document,
    readonly port: DeskPort,
    readonly me: string,
    readonly offsetMin: number,
    readonly shell: Shell,
    readonly starter: Starter,
  ) {
    this.el = doc.createElement("div");
    this.el.className = "desk";
    this.boards = new BoardsState(this);
    port.onEvent((e: Event) => {
      if (this.closed) return;
      onEvent(this, e);
      this.notify();
    });
    // The offline banner's countdown and the agent panes' refresh move on their own.
    const t = setInterval(() => this.tick(), 1000);
    // A timer never keeps a test process alive.
    (t as unknown as { unref?: () => void }).unref?.();
    this.timers.push(t);
    render(this);
  }

  /** Ask the network side; false when it stopped. */
  ask(c: Cmd): boolean {
    try {
      this.port.send(c);
      return true;
    } catch {
      this.status = "the network side stopped";
      return false;
    }
  }

  /** A fresh generation for an asked read. */
  generation(): number {
    this.readSeq += 1;
    return this.readSeq;
  }

  /** Draw again soon (once however often asked before). */
  notify(): void {
    if (this.queued || this.closed) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (!this.closed) render(this);
    });
  }

  /** Draw now (tests). */
  draw(): void {
    this.queued = false;
    render(this);
  }

  private tick(): void {
    if (this.offlineUntil !== undefined) this.notify();
    this.ticks += 1;
    if (this.ticks % (REFRESH_MS / 1000) === 0) this.refresh();
  }

  /** Every 15 s: the open group whose read failed and the agent panes are read again. */
  refresh(): void {
    refreshGroup(this);
    this.boards.tick();
    this.notify();
  }

  /** The current project's (id, name). */
  project(): [string, string] | undefined {
    return this.projects.find(([id]) => id === this.current);
  }

  /** The current project's sidebar. */
  sidebar(): Sidebar | undefined {
    return this.current === undefined ? undefined : this.sidebars.get(this.current);
  }

  /** The open chat's key. */
  openKey(): ChatKey | undefined {
    return this.pane.pane === "chat" ? this.pane.row.key : undefined;
  }

  chooseProject(id: string): void {
    this.current = id;
    this.pane = { pane: "for_you" };
    this.notify();
  }

  showForYou(): void {
    this.pane = { pane: "for_you" };
    this.notify();
  }

  /** Done for me: acknowledge `f` (only the viewer's own delivery). */
  done(f: ForYou): void {
    this.ask({ c: "ack", project: f.project_id, message: f.message_id });
  }

  /** The open chat's rows, as drawn. */
  rows(): MessageRow[] {
    if (this.pane.pane !== "chat") return [];
    const key = this.pane.row.key;
    const items = this.live.chat(key) ?? [];
    const mine = new Set(
      this.live
        .forYou()
        .filter((f) => f.project_id === key[0])
        .map((f) => f.message_id),
    );
    const rows = items.map((m) =>
      messageRow(m, this.offsetMin, mine.has(String((m as { id?: unknown }).id))),
    );
    withReplies(rows);
    return rows;
  }

  /** The things for you in the current project, oldest first. */
  forYou(): ForYou[] {
    const p = this.current;
    return p === undefined ? [] : this.live.forYou().filter((f) => f.project_id === p);
  }

  /** Whether more work waits on the server than is shown. */
  forYouMore(): boolean {
    return this.live.forYouMore;
  }

  loadNote(key: ChatKey): string | undefined {
    return this.loadNotes.get(k(key));
  }

  sendNote(key: ChatKey): string | undefined {
    return this.sendNotes.get(k(key));
  }

  setServer(server: string): void {
    this.server = server;
  }

  setCa(ca: string | undefined): void {
    this.ca = ca;
  }

  setFavorites(ids: string[]): void {
    this.boards.setFavorites(ids);
  }

  setAppearance(value: string): void {
    this.boards.setAppearance(value);
  }

  /** Settings › Servers: the CA file was not taken (why); `kept`: saved for the next start all the same. */
  caRefused(why: string, kept?: { saved: string | undefined }): void {
    this.boards.caRefused(why, kept);
    this.notify();
  }

  /** What this desk hands over (`forChange`: Settings › Servers, files still on their way kept to retry). */
  handoff(who: Who, forChange: boolean): Handoff {
    return {
      server: who.server,
      username: who.username,
      device_id: who.device_id,
      drafts: drafts(this),
      replies: replies(this),
      files: forChange ? this.attach.forChange() : this.attach.kept(),
      waiting: waiting(this),
    };
  }

  /** What the earlier desk of the same account on the same server handed over. */
  restore(h: Handoff): void {
    restoreDrafts(this, h.drafts);
    restoreReplies(this, h.replies);
    this.attach.restore(this, h.files);
    restoreWaiting(this, h.waiting);
    this.notify();
  }

  /** The desk is gone: its worker stops, nothing more is drawn. */
  close(): void {
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.attach.close();
    this.boards.close();
    this.port.stop();
  }
}
