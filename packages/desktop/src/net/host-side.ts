/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The network process's side of the window (crates/hitmeup-desktop
// src/root.rs Network): it keeps the current sign-in (the saved one, then
// what a first run or Settings › Servers put in place), starts and stops each
// desk's network side, notes a signed-out device for the next sign-in of its
// account, and keeps this device's appearance and favorites files.

import { session } from "@hitmeup/desktop-core";
import type { Appearance } from "@hitmeup/desktop-core/src/appearance.ts";
import * as appearance from "@hitmeup/desktop-core/src/appearance-file.ts";
import { loadFavorites, star } from "@hitmeup/desktop-core/src/favorites.ts";
import { deviceName } from "@hitmeup/desktop-core/src/firstrun.ts";
import { handOver } from "@hitmeup/desktop-core/src/takeover.ts";
import { type FromHost, type ToHost, whoOf } from "../host.ts";
import { no, ok, tryRes } from "../protocol.ts";
import { Bridge, type BridgeOptions } from "./bridge.ts";
import { SignInNet } from "./signin-net.ts";

export class HostSide {
  /** The sign-in desks start with. */
  current: session.Session | undefined;
  private signin: SignInNet;
  private desks = new Map<number, Bridge>();
  private staged = new Map<number, session.Staged>();

  constructor(
    private readonly dir: string,
    private readonly emit: (m: FromHost) => void,
    env: (k: string) => string | undefined = (k) => process.env[k],
    private readonly options: BridgeOptions = {},
  ) {
    this.current = session.load(dir);
    this.device = deviceName(env);
    this.signin = this.newSignIn();
  }

  private readonly device: string;

  /** A first run's sign-in, numbering its attempts from the start (a page counts from 1). */
  private newSignIn(): SignInNet {
    const s: SignInNet = new SignInNet(this.dir, this.device, (ev) => {
      // Only the current page's sign-in moves the current session on, or says anything.
      if (s !== this.signin) return;
      if (ev.e === "done" && s.signedIn !== undefined) this.current = s.signedIn;
      this.emit({ k: "signin", ev });
    });
    return s;
  }

  /** The window's first message: the saved sign-in and the settings kept. */
  hello(
    // Minutes east of UTC here, now.
    offsetMin = -new Date().getTimezoneOffset(),
    platform: string = process.platform,
  ): FromHost {
    const m: FromHost = {
      k: "hello",
      appearance: appearance.load(this.dir),
      favorites: [...loadFavorites(this.dir)],
      offset_min: offsetMin,
      platform,
    };
    if (this.current !== undefined) m.who = whoOf(this.current);
    return m;
  }

  handle(m: ToHost): void {
    switch (m.k) {
      case "hello":
        // A new page: the earlier one's sign-in stops (it saves nothing more), its staged CA files
        // are forgotten, and the new page's attempts count from the start, as its own do.
        this.signin.close();
        this.signin = this.newSignIn();
        {
          const old = [...this.staged.values()];
          this.staged.clear();
          // A file that will not go is only noted: the new page gets its first word anyway.
          for (const st of old)
            try {
              st.file[Symbol.dispose]();
            } catch (e) {
              process.stderr.write(
                `hitmeup-net: a staged sign-in stays: ${(e as Error).message}\n`,
              );
            }
        }
        this.emit(this.hello());
        break;
      case "signin":
        this.signin.handle(m.cmd);
        break;
      case "desk_start":
        this.startDesk(m.desk);
        break;
      case "desk":
        this.desks.get(m.desk)?.handle(m.cmd);
        break;
      case "desk_stop":
        this.desks.get(m.desk)?.close();
        this.desks.delete(m.desk);
        break;
      case "hand_over":
        this.handOver(m.req);
        break;
      case "stage_ca":
        this.stageCa(m.req, m.path);
        break;
      case "commit":
        this.commit(m.req);
        break;
      case "appearance": {
        const result = tryRes(() => (appearance.save(this.dir, m.value as Appearance), null));
        this.emit({ k: "appearance_kept", result });
        break;
      }
      case "star": {
        const result = tryRes(() => [...star(this.dir, m.project, m.on)]);
        this.emit({ k: "starred", req: m.req, result });
        break;
      }
    }
  }

  /** Note the current sign-in's device as signed out: its outbox is for the next sign-in of the same account. */
  private handOver(req: number): void {
    const s = this.current;
    const result =
      s === undefined
        ? no<null>("No sign-in to note.")
        : tryRes(() => (handOver(this.dir, s.server, s.username, s.device_id), null));
    this.emit({ k: "handed", req, result });
  }

  private startDesk(n: number): void {
    const s = this.current;
    if (s === undefined) {
      this.emit({ k: "desk", desk: n, ev: { e: "sign_in", why: "auth.required: not signed in" } });
      return;
    }
    this.desks.get(n)?.close();
    this.desks.set(
      n,
      new Bridge(s, this.dir, (ev) => this.emit({ k: "desk", desk: n, ev }), this.options),
    );
  }

  /** Settings › Servers: the same sign-in trusting the CA file at `path` (none: the system's roots only), staged. */
  private stageCa(req: number, path: string | undefined): void {
    const s = this.current;
    if (s === undefined) {
      this.emit({ k: "staged", req, result: no("No sign-in to change.") });
      return;
    }
    const r = tryRes(() => session.stage(this.dir, session.withCa(s, path)));
    if (!r.ok) {
      this.emit({ k: "staged", req, result: no(r.why) });
      return;
    }
    this.staged.set(req, r.value);
    this.emit({ k: "staged", req, result: ok(whoOf(r.value.session)) });
  }

  /** Put staged request `req` in place (only it; every other staged file goes). */
  private commit(req: number): void {
    const st = this.staged.get(req);
    for (const [r, other] of this.staged) if (r !== req) other.file[Symbol.dispose]();
    this.staged.clear();
    if (st === undefined) {
      this.emit({ k: "committed", req, result: no("Nothing staged.") });
      return;
    }
    const r = tryRes(() => st.commit());
    if (r.ok) this.current = r.value;
    this.emit({ k: "committed", req, result: r.ok ? ok(whoOf(r.value)) : no(r.why) });
  }

  /** The window is gone: nothing more is saved or sent. */
  close(): void {
    this.signin.close();
    for (const d of this.desks.values()) d.close();
    this.desks.clear();
    for (const st of this.staged.values()) st.file[Symbol.dispose]();
  }
}
