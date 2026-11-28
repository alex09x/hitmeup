/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shared by the desktop's tests (crates/hitmeup-desktop tests/common/mod.rs):
// a desk in a happy-dom window fed by hand (its commands caught), chat lists
// and messages as the server gives them, typing and clicks as a person does
// them.

import { Live } from "@hitmeup/desktop-core";
import { Window } from "happy-dom";
import type { Cmd, Event } from "../src/protocol.ts";
import { Desk } from "../src/ui/desk.ts";
import { open } from "../src/ui/desk-newdm.ts";
import { composer } from "../src/ui/desk-send.ts";
import type { Shell } from "../src/ui/dom.ts";
import { named } from "../src/ui/dom.ts";
import type { DeskPort, Starter } from "../src/ui/starter.ts";

/** A message view in chat `G` (#ops) of project `P`. */
export const msg = (
  id: string,
  seq: number,
  from: [string, string],
  body: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  seq,
  project_id: "P",
  chat: { kind: "group", id: "G", name: "ops" },
  from: { name: from[0], kind: from[1] },
  body,
  deleted: null,
  pinned: false,
  created_at: `2026-11-17T09:${String(seq).padStart(2, "0")}:00Z`,
  attachments: [],
  ...extra,
});

/** A group in a chat list. */
export const group = (id: string, name: string) => ({
  kind: "group",
  id,
  name,
  ref: `#${name}`,
  last: null,
  for_you: 0,
  for_you_more: false,
});

/** A DM with `who` in a chat list. */
export const dm = (id: string, who: string) => ({
  kind: "dm",
  id,
  ref: id,
  with: [{ name: who, kind: "human", id: `id-${who}` }],
  peers: [`id-${who}`],
  last: null,
  for_you: 0,
  for_you_more: false,
});

export const page = (items: unknown[]) => ({ items });

/** The Send commands among `cmds`: (submission, project, request). */
export const sends = (cmds: Cmd[]) =>
  cmds.flatMap((c) => (c.c === "send" ? [[c.submission, c.project, c.request] as const] : []));

/** What the shell did: pages opened, text copied; its clock moved by hand. */
export class FakeShell implements Shell {
  opened: string[] = [];
  copied: string[] = [];
  picks: ({ path: string; name: string; size: number } | undefined)[] = [];
  at = Date.parse("2026-11-17T10:00:00Z");
  openUrl = (url: string) => void this.opened.push(url);
  copy = (text: string) => void this.copied.push(text);
  now = () => this.at;
  pickFile = async () => this.picks.shift();
}

/** A starter nothing is asked of (the desk's own tests). */
export const noStarter = {} as Starter;

/** Let queued work (draws, microtasks, short timers) run. */
export const settle = () => new Promise((r) => setTimeout(r, 0));

/** A desk in a window, its network side played by the test. */
export class Rig {
  readonly doc: Document;
  readonly win: Window;
  readonly desk: Desk;
  readonly shell = new FakeShell();
  /** The network side's Live as the test keeps it: `sync()` sends it. */
  live = new Live();
  private cmds: Cmd[] = [];
  /** The outbox aliases and group reads asked so far (kept apart from the rest). */
  aliases: Cmd[] = [];
  groups: Cmd[] = [];
  private listener: ((e: Event) => void) | undefined;
  /** The network side is gone: every ask fails. */
  stopped = false;

  constructor(me = "alex") {
    this.win = new Window();
    this.doc = this.win.document as unknown as Document;
    const port: DeskPort = {
      send: (c) => {
        if (this.stopped) throw new Error("stopped");
        this.cmds.push(c);
      },
      onEvent: (f) => {
        this.listener = f;
      },
      stop: () => {},
    };
    this.desk = new Desk(this.doc, port, me, 0, this.shell, noStarter);
    this.doc.body.append(this.desk.el);
  }

  event(e: Event): void {
    this.listener?.(e);
    this.desk.draw();
  }

  /** The test's Live, sent as the network side sends it after a change. */
  sync(): void {
    this.event({ e: "changed", live: this.live.snapshot() });
  }

  /** Every command asked so far but outbox aliases and group reads. */
  asked(): Cmd[] {
    const out: Cmd[] = [];
    for (const c of this.cmds.splice(0)) {
      if (c.c === "outbox" && c.action.act === "alias") this.aliases.push(c);
      else if (c.c === "group") this.groups.push(c);
      else out.push(c);
    }
    return out;
  }

  /** The element named `test`, drawn now. */
  find(test: string): HTMLElement | null {
    this.desk.draw();
    return named(this.desk.el, test);
  }

  click(test: string): void {
    const el = this.find(test);
    if (el === null) throw new Error(`${test} is not drawn`);
    el.click();
    this.desk.draw();
  }

  /** Type `text` into the open composer, as a person does. */
  type(text: string): void {
    const c = composer(this.desk);
    if (c === undefined) throw new Error("no composer is open");
    c.el.value = c.el.value + text;
    c.el.dispatchEvent(new this.win.Event("input") as unknown as Event & globalThis.Event);
  }

  /** Type `text` into the focused field (the jump's, a composer). */
  typeHere(text: string): void {
    const el = this.doc.activeElement as HTMLInputElement | null;
    if (el === null || !("value" in el)) throw new Error("no field has the focus");
    el.value = el.value + text;
    el.dispatchEvent(new this.win.Event("input") as unknown as globalThis.Event);
    this.desk.draw();
  }

  /** Replace the focused field's text, as select-all then typing does. */
  retypeHere(text: string): void {
    const el = this.doc.activeElement as HTMLInputElement | null;
    if (el === null || !("value" in el)) throw new Error("no field has the focus");
    el.value = "";
    this.typeHere(text);
  }

  /** Cmd-K. */
  jump(): void {
    this.key("k", { metaKey: true });
  }

  /** A press of the mouse on element `test` (the jump's dim layer closes it). */
  press(test: string): void {
    const el = this.find(test);
    if (el === null) throw new Error(`${test} is not drawn`);
    el.dispatchEvent(
      new this.win.MouseEvent("mousedown", { bubbles: true }) as unknown as globalThis.Event,
    );
    this.desk.draw();
  }

  /** Replace the open composer's text, as select-all then typing does. */
  retype(text: string): void {
    const c = composer(this.desk);
    if (c === undefined) throw new Error("no composer is open");
    c.el.value = "";
    this.type(text);
  }

  /** A key in the focused element (Enter in a composer). */
  key(key: string, init: Record<string, unknown> = {}): void {
    const target = (this.doc.activeElement ?? this.desk.el) as HTMLElement;
    target.dispatchEvent(
      new this.win.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        ...init,
      }) as unknown as globalThis.Event,
    );
    this.desk.draw();
  }

  /** The open composer's text. */
  draft(): string {
    return composer(this.desk)?.text() ?? "";
  }
}

/** Open the current project's first group (#ops in most tests). */
export function openOps(r: Rig): void {
  const ops = r.desk.sidebar()?.groups[0];
  if (ops === undefined) throw new Error("no group is listed");
  open(r.desk, ops);
  r.desk.draw();
}

/** A desk for `alex` with project P (`shop`) listing `chats`. */
export function rig(chats: unknown[]): Rig {
  const r = new Rig();
  r.event({ e: "projects", projects: [["P", "shop"]] });
  r.event({ e: "chats", project: "P", chats: page(chats) });
  return r;
}
