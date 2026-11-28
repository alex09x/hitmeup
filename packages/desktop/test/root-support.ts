/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The root's network sides played by the test (crates/hitmeup-desktop
// tests/common/root.rs): the desks and first runs it started, the devices it
// noted as signed out, the sessions staged and put in place, and the steps of
// a sign-in-again cycle.

import { Window } from "happy-dom";
import type { Cmd, Event, Res, SignInCmd, SignInEvent, Who } from "../src/protocol.ts";
import type { Desk } from "../src/ui/desk.ts";
import { open } from "../src/ui/desk-newdm.ts";
import { composer } from "../src/ui/desk-send.ts";
import { Root } from "../src/ui/root.ts";
import type { SignIn } from "../src/ui/signin.ts";
import type { DeskPort, Starter } from "../src/ui/starter.ts";
import { FakeShell, page, settle } from "./support.ts";

/** A desk the root started: its sign-in, the devices noted BEFORE it started, how to feed it, what it asked. */
export type Started = {
  who: Who;
  noted: string[];
  event: (e: Event) => void;
  cmds: Cmd[];
  stopped: boolean;
};

/** A first run the root started: what it asked, how to answer it. */
export type FirstRun = { cmds: SignInCmd[]; event: (e: SignInEvent) => void };

export class Fake implements Starter {
  desks: Started[] = [];
  signIns: FirstRun[] = [];
  noted: string[] = [];
  /** How many notes fail before one works. */
  fail = 0;
  /** The sessions staged, and those put in place (Settings › Servers). */
  staged: Who[] = [];
  saved: Who[] = [];
  /** Refuse the next staging with this, if set. */
  stageRefusal: string | undefined;

  /** Why the network side is gone, if it is (set by a test). */
  stoppedWhy: string | undefined;

  gone(): string | undefined {
    return this.stoppedWhy;
  }

  desk(who: Who): DeskPort {
    let listener: ((e: Event) => void) | undefined;
    const s: Started = {
      who,
      noted: [...this.noted],
      event: (e) => listener?.(e),
      cmds: [],
      stopped: false,
    };
    this.desks.push(s);
    return {
      send: (c) => void s.cmds.push(c),
      onEvent: (f) => {
        listener = f;
      },
      stop: () => {
        s.stopped = true;
      },
    };
  }

  async handOver(who: Who): Promise<Res<null>> {
    if (this.fail > 0) {
      this.fail -= 1;
      return { ok: false, why: "disk full" };
    }
    this.noted.push(who.device_id);
    return { ok: true, value: null };
  }

  signIn() {
    let listener: ((e: SignInEvent) => void) | undefined;
    const run: FirstRun = { cmds: [], event: (e) => listener?.(e) };
    this.signIns.push(run);
    return {
      send: (c: SignInCmd) => void run.cmds.push(c),
      onEvent: (f: (e: SignInEvent) => void) => {
        listener = f;
      },
    };
  }

  /** How long each staging takes (ms), in the order asked: the jobs may end in any order. */
  stageDelays: number[] = [];

  async stageCa(path: string | undefined) {
    const current = this.desks.at(-1)?.who;
    const delay = this.stageDelays.shift() ?? 0;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    if (this.stageRefusal !== undefined || current === undefined)
      return {
        result: { ok: false, why: this.stageRefusal ?? "none" } as Res<Who>,
        commit: async () => ({ ok: false, why: "none" }) as Res<Who>,
      };
    const next: Who = { ...current };
    if (path === undefined) delete next.ca_file;
    else next.ca_file = path;
    this.staged.push(next);
    return {
      result: { ok: true, value: next } as Res<Who>,
      commit: async (): Promise<Res<Who>> => {
        this.saved.push(next);
        return { ok: true, value: next };
      },
    };
  }

  /** What the favorites file holds: each star changes it, as the network process does. */
  starred: string[] = [];
  /** Answers to stars held back until let go (a slow file), when set. */
  holdStars: (() => void)[] | undefined;

  async star(project: string, on: boolean): Promise<Res<string[]>> {
    // Written in the order asked, as the network process does; only the answer may wait.
    this.starred = on
      ? [...new Set([...this.starred, project])]
      : this.starred.filter((p) => p !== project);
    const value = [...this.starred];
    if (this.holdStars !== undefined) await new Promise<void>((r) => this.holdStars?.push(r));
    return { ok: true, value };
  }

  /** The appearances kept, in order. */
  appearances: string[] = [];

  async keepAppearance(value: string): Promise<Res<null>> {
    this.appearances.push(value);
    return { ok: true, value: null };
  }
}

export const who = (username: string, device: string): Who => ({
  server: "https://hitmeup.example",
  username,
  device_id: device,
});

/** A root in a happy-dom window, signed in as `first` (or the first run). */
export function rootWith(fake: Fake, first: Who | undefined) {
  const win = new Window();
  const doc = win.document as unknown as Document;
  const shell = new FakeShell();
  const root = new Root(doc, fake, shell, first, { offsetMin: 0 });
  doc.body.append(root.el);
  const key = (k: string, init: Record<string, unknown> = {}) =>
    (doc.activeElement ?? doc.body).dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: k,
        bubbles: true,
        ...init,
      }) as unknown as globalThis.Event,
    );
  const type = (text: string) => {
    const el = doc.activeElement as HTMLInputElement;
    el.value = el.value + text;
    el.dispatchEvent(new win.Event("input") as unknown as globalThis.Event);
  };
  return { root, doc, win, shell, key, type };
}

export function theDesk(root: Root): Desk {
  if (root.screen.kind !== "desk") throw new Error("the desk is shown");
  return root.screen.d;
}

export function theSignIn(root: Root): SignIn {
  if (root.screen.kind !== "signin") throw new Error("the first run is shown");
  return root.screen.s;
}

/** Desk number `n` gets project P with #ops, and #ops is opened. */
export function openOpsOf(fake: Fake, n: number, root: Root): void {
  const s = fake.desks[n];
  if (s === undefined) throw new Error(`no desk ${n}`);
  s.event({ e: "projects", projects: [["P", "shop"]] });
  s.event({
    e: "chats",
    project: "P",
    chats: { items: [{ kind: "group", id: "G", name: "ops", ref: "#ops" }] },
  });
  const d = theDesk(root);
  const row = d.sidebar()?.groups[0];
  if (row === undefined) throw new Error("ops");
  open(d, row);
  d.draw();
}

export const draftOf = (root: Root) => composer(theDesk(root))?.text() ?? "";

/** Desk `n` is refused; the first run signs in as `next`. */
export async function signInAgain(
  fake: Fake,
  n: number,
  next: Who,
  root: Root,
  key: (k: string) => void,
): Promise<void> {
  fake.desks[n]?.event({ e: "sign_in", why: "auth.invalid: revoked" });
  await settle();
  const s = theSignIn(root);
  if (!String(s.error).includes("Sign in again")) throw new Error(`why: ${s.error}`);
  // The same server is offered again: Enter signs in to it.
  if (s.address.text() !== "https://hitmeup.example")
    throw new Error(`offered: ${s.address.text()}`);
  key("Enter");
  const run = fake.signIns.at(-1);
  const begin = run?.cmds.find((c) => c.c === "begin");
  if (run === undefined || begin?.c !== "begin") throw new Error("a sign-in began");
  run.event({ e: "done", attempt: begin.attempt, who: next });
  await settle();
}

export { page };
