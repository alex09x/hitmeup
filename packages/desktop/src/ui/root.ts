/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The window's root (crates/hitmeup-desktop src/root.rs): the first run until
// signed in, then the desk; back to the first run (saying why) when the server
// no longer takes the device's sign-in. Nothing written is lost by that: the
// desk's drafts and its device are handed over, and when the SAME account
// signs in again on the SAME server the new desk gets the drafts back and its
// outbox takes over the earlier device's queue. Another account or server gets
// neither.

import { signInAgain } from "@hitmeup/desktop-core/src/notices.ts";
import { NETWORK_STOPPED, type Who } from "../protocol.ts";
import { Desk, type Handoff } from "./desk.ts";
import type { Kept } from "./desk-boards.ts";
import { showKeptStars } from "./desk-projects.ts";
import { showServers } from "./desk-servers.ts";
import type { Shell } from "./dom.ts";
import { SignIn } from "./signin.ts";
import type { Starter } from "./starter.ts";

/** Why the first run waits: `e` from noting the signed-out device. */
const blockedBy = (e: string) =>
  `This device's unsent messages could not be noted for the next sign-in, so signing in waits: ${e}`;

/** Whether `h` is the same account on the same server as `who`. */
const same = (h: Handoff, who: Who) => h.server === who.server && h.username === who.username;

export type Screen = { kind: "signin"; s: SignIn } | { kind: "desk"; d: Desk };

export type RootOptions = {
  offsetMin: number;
  favorites?: string[];
  appearance?: string;
  /** The computer's platform (`darwin`, `win32`, `linux`): the theme's monospace font. */
  platform?: string;
};

export class Root {
  readonly el: HTMLElement;
  screen!: Screen;
  /** The newest Settings › Servers request: an older one done last never writes. */
  private newest = 0;
  /** What this device's files hold, for every desk of the window. */
  private readonly kept: Kept;

  constructor(
    private readonly doc: Document,
    private readonly start: Starter,
    private readonly shell: Shell,
    who: Who | undefined,
    private readonly options: RootOptions,
  ) {
    this.kept = {
      appearance: options.appearance ?? "dark",
      favorites: [...(options.favorites ?? [])],
      changed: (by) => this.keptLate(by),
    };
    this.el = doc.createElement("div");
    this.el.className = "root";
    if (who === undefined)
      this.show({ kind: "signin", s: this.signIn(undefined, undefined, undefined) });
    else this.show({ kind: "desk", d: this.desk(who, undefined) });
  }

  private show(s: Screen): void {
    if (this.screen?.kind === "signin" && this.screen.s !== (s.kind === "signin" ? s.s : undefined))
      this.screen.s.close();
    this.screen = s;
    this.el.replaceChildren(s.kind === "signin" ? s.s.el : s.d.el);
    if (s.kind === "signin") s.s.address.el.focus();
  }

  /**
   * A keep of a desk no longer shown came back: the desk shown sees it too,
   * except where it chose or starred since (its own choice, its stars on
   * their way or not kept, stand).
   */
  private keptLate(by: Desk): void {
    if (this.screen?.kind !== "desk" || this.screen.d === by) return;
    const d = this.screen.d;
    let changed = false;
    if (d.boards.appearance.asked === 0 && d.boards.appearance.chosen !== this.kept.appearance) {
      d.setAppearance(this.kept.appearance);
      changed = true;
    }
    if (showKeptStars(d)) changed = true;
    if (changed) d.notify();
  }

  /** The desk for `who`, with what `before` handed over if it is the same account on the same server. */
  private desk(who: Who, before: Handoff | undefined): Desk {
    const kept = before !== undefined && same(before, who) ? before : undefined;
    const d = new Desk(
      this.doc,
      this.start.desk(who),
      who.username,
      this.options.offsetMin,
      this.shell,
      this.start,
    );
    d.setServer(who.server);
    d.setCa(who.ca_file);
    if (this.options.platform !== undefined) d.platform = this.options.platform;
    // What this device keeps now (the files as they are, as the Rust app reads them again), never
    // the start's: every desk keeps it up to date.
    d.boards.kept = this.kept;
    d.setFavorites(this.kept.favorites);
    d.setAppearance(this.kept.appearance);
    if (kept !== undefined) d.restore(kept);
    // Settings › Servers: the same sign-in trusting another CA file, staged off the window; put in place only
    // for the newest request of the desk still shown, so what is saved is always what runs.
    d.onUseCa = async (path) => {
      this.newest += 1;
      const ask = this.newest;
      const staged = await this.start.stageCa(path);
      const shown = () => this.screen.kind === "desk" && this.screen.d === d && this.newest === ask;
      if (!shown()) return;
      if (!staged.result.ok) return d.caRefused(staged.result.why);
      const done = await staged.commit();
      if (!shown()) return;
      if (!done.ok) return d.caRefused(done.why);
      // The network side gone since (nothing could start a desk now): this desk stays, and says
      // what became of the file. (One desk at a time owns this device's outbox: never two.)
      const gone = this.start.gone?.();
      if (gone !== undefined) return d.caRefused(gone, { saved: done.value.ca_file });
      const handoff = d.handoff(done.value, true);
      d.close();
      const next = this.desk(done.value, handoff);
      // Gone only after the commit was answered (its stop came next): the new desk never starts,
      // and says what became of the file instead of the old one.
      const saved = { saved: done.value.ca_file };
      next.onStoppedUnstarted = () => {
        // Where it is said, in front of the person who just asked for the file.
        showServers(next);
        next.caRefused(NETWORK_STOPPED, saved);
      };
      this.show({ kind: "desk", d: next });
    };
    d.onSignInNeeded = async (why) => {
      // A desk replaced since no longer owns the screen or the device.
      if (this.screen.kind !== "desk" || this.screen.d !== d) return;
      // Noted on disk before anything else: a crash from here on still leaves this device's outbox to the next sign-in.
      const noted = await this.start.handOver(who);
      if (this.screen.kind !== "desk" || this.screen.d !== d) return;
      const handoff = d.handoff(who, false);
      d.close();
      const s = this.signIn(
        handoff,
        signInAgain(why, who.server),
        noted.ok ? undefined : [who, noted.why],
      );
      // The same server (and its CA file) is offered again.
      s.prefill(who);
      this.show({ kind: "signin", s });
    };
    return d;
  }

  /** The first run (saying `why`), keeping `before` for the desk that follows; blocked while `unnoted`. */
  private signIn(
    before: Handoff | undefined,
    why: string | undefined,
    unnoted: [Who, string] | undefined,
  ): SignIn {
    const s = new SignIn(this.doc, this.start.signIn(), this.shell);
    s.error = why;
    s.blocked = unnoted === undefined ? undefined : blockedBy(unnoted[1]);
    if (unnoted !== undefined)
      s.onRetryNote = async () => {
        const now = await this.start.handOver(unnoted[0]);
        s.blocked = now.ok ? undefined : blockedBy(now.why);
        s.render();
      };
    s.onSignedIn = (who) => this.show({ kind: "desk", d: this.desk(who, before) });
    s.render();
    return s;
  }
}
