/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desktop's sign-in (crates/hitmeup-desktop-core/src/session.rs): a
// device code of kind `desktop`, approved in the browser (WebAuthn lives
// there), then kept in `<dir>/session.json`, mode 0600. The dir is
// `$HITMEUP_DESKTOP_DIR`, else `$XDG_CONFIG_HOME/hitmeup-desktop`, else
// `~/.config/hitmeup-desktop`.

import { realpathSync } from "node:fs";
import { join } from "node:path";
import { Client, ClientError, files, login } from "@hitmeup/client";
import { z } from "zod";

const FILE = "session.json";
const VERSION = "0.1.0";

/** A saved sign-in. */
export const Session = z.object({
  /** Server origin. */
  server: z.string(),
  /** Bearer token (secret). */
  token: z.string(),
  /** The device the token belongs to. */
  device_id: z.string(),
  /** Username. */
  username: z.string(),
  /** Extra root CA used for this server. */
  ca_file: z.string().optional(),
});
export type Session = z.infer<typeof Session>;

/** The client software string the desktop sends. */
export const clientName = () => `hitmeup-desktop/${VERSION}`;

/** A client for session `s`'s server, signed in. */
export function clientOf(s: Session): Client {
  const opts = { clientName: clientName(), ...(s.ca_file ? { caFile: s.ca_file } : {}) };
  return new Client(s.server, opts).withToken(s.token);
}

/** The default dir from the environment. */
export function defaultDir(env: (k: string) => string | undefined): string {
  const own = env("HITMEUP_DESKTOP_DIR");
  if (own) return own;
  const xdg = env("XDG_CONFIG_HOME");
  if (xdg) return join(xdg, "hitmeup-desktop");
  return join(env("HOME") ?? env("USERPROFILE") ?? ".", ".config", "hitmeup-desktop");
}

/** The saved sign-in, if any. */
export function load(dir: string): Session | undefined {
  const v = files.loadJson(dir, FILE);
  if (v === undefined) return undefined;
  const s = Session.safeParse(v);
  if (!s.success) throw new Error(`${join(dir, FILE)} is damaged: ${s.error.message}`);
  return s.data;
}

const body = (s: Session) => JSON.stringify(s, null, 2);

/** Save `s` (atomically, owner-only). */
export function save(dir: string, s: Session): void {
  files.save(dir, FILE, body(s));
}

/** Forget the saved sign-in. */
export function forget(dir: string): void {
  files.remove(dir, FILE);
}

/** `path` by its canonical path, or `cannot` with why. */
function canonical(path: string, cannot: (why: string) => Error): string {
  try {
    return realpathSync(path);
  } catch (e) {
    throw cannot((e as Error).message);
  }
}

/**
 * `s` trusting the CA file at `ca` too (undefined: the system's roots only),
 * checked first (Settings › Servers): the file is kept by its canonical path
 * and must read as a certificate file the client's one bounded loader takes;
 * why not otherwise.
 */
export function withCa(s: Session, ca: string | undefined): Session {
  const next: Session = { ...s };
  delete next.ca_file;
  if (ca !== undefined) {
    next.ca_file = canonical(ca, (why) => new Error(`Can't read ${ca}: ${why}`));
  }
  try {
    clientOf(next);
  } catch (e) {
    const why = (e as Error).message;
    throw new Error(next.ca_file ? `${next.ca_file} is not a CA file (${why}).` : why);
  }
  return next;
}

/** Why a sign-in did not finish: the server refused or was away, or the session could not be saved. */
export class SignInError extends Error {
  constructor(
    readonly kind: "client" | "save",
    override readonly cause: unknown,
  ) {
    super((cause as Error).message);
  }
}

/**
 * Which sign-in attempt may save now: the window moves it on (a new attempt,
 * a cancel, a closed screen) and a save puts its file in place in the same
 * synchronous step, so the two never interleave.
 */
export class Attempts {
  #n = 0;

  /** The current attempt's number (0: none yet). */
  current(): number {
    return this.#n;
  }

  /** Move on: a new current attempt, its number. */
  next(): number {
    this.#n += 1;
    return this.#n;
  }

  /** `f()` while attempt `n` is current; undefined when it is not. */
  whileCurrent<T>(n: number, f: () => T): T | undefined {
    return this.#n === n ? f() : undefined;
  }
}

/** A session written and synced to a temp file, not in place yet. */
export class Staged {
  constructor(
    readonly session: Session,
    readonly file: files.Staged,
  ) {}

  /** Put it in place now (its caller decides it is still wanted). */
  commit(): Session {
    this.file.commit();
    return this.session;
  }

  /**
   * Put it in place only while attempt `n` is current. Undefined: given up
   * first; the temp file goes, the saved session is untouched.
   */
  commitIf(attempts: Attempts, n: number): Session | undefined {
    try {
      const done = attempts.whileCurrent(n, () => {
        this.file.commit();
        return true;
      });
      return done === true ? this.session : undefined;
    } catch (e) {
      throw new SignInError("save", e);
    } finally {
      this.file[Symbol.dispose]();
    }
  }
}

/** Stage `s` for `dir` (the slow part of the save). */
export function stage(dir: string, s: Session): Staged {
  try {
    return new Staged(s, files.stage(dir, FILE, body(s)));
  } catch (e) {
    throw new SignInError("save", e);
  }
}

/** A sign-in waiting for its approval in the browser. */
export class Pending {
  constructor(
    readonly client: Client,
    readonly start: login.LoginStart,
    readonly caFile: string | undefined,
  ) {}

  /** The code the person checks in the browser. */
  get userCode(): string {
    return this.start.user_code;
  }

  /** Where the person approves it. */
  get verificationUrl(): string {
    return this.start.verification_url;
  }

  /** How long the code stays valid (seconds from the start). */
  get expiresInS(): number {
    return this.start.expires_in_s;
  }

  /** Wait for the approval (polling as the server says; `sleep` is injected): the session, NOT saved yet. */
  async approved(sleep: (ms: number) => Promise<void>): Promise<Session> {
    let l: Awaited<ReturnType<typeof login.finishLogin>>;
    try {
      l = await login.finishLogin(this.client, this.start, sleep);
    } catch (e) {
      throw new SignInError("client", e);
    }
    const s: Session = {
      server: this.client.server,
      token: l.token,
      device_id: l.device.id,
      username: l.account.username,
    };
    if (this.caFile !== undefined) s.ca_file = this.caFile;
    return s;
  }

  /** Wait for the approval, then save the session in `dir`. */
  async complete(dir: string, sleep: (ms: number) => Promise<void>): Promise<Session> {
    const s = await this.approved(sleep);
    try {
      save(dir, s);
    } catch (e) {
      throw new SignInError("save", e);
    }
    return s;
  }

  /**
   * `complete` for attempt `n` of `attempts`, which may be given up
   * meanwhile: saved only if `n` is still current when the file is put in
   * place; undefined, with the saved session untouched, when it no longer is.
   */
  async completeIf(
    dir: string,
    sleep: (ms: number) => Promise<void>,
    attempts: Attempts,
    n: number,
  ): Promise<Session | undefined> {
    return stage(dir, await this.approved(sleep)).commitIf(attempts, n);
  }
}

/**
 * Start signing in to `server` as device `deviceName` (kind `desktop`). An
 * extra CA file is kept by its canonical path, so a restart from another
 * working directory reads the same file.
 */
export async function begin(server: string, deviceName: string, caFile?: string): Promise<Pending> {
  const ca =
    caFile === undefined
      ? undefined
      : canonical(caFile, (why) => ClientError.config(`cannot read ${caFile}: ${why}`));
  const client = new Client(server, { clientName: clientName(), ...(ca ? { caFile: ca } : {}) });
  const start = await login.startLogin(client, deviceName, "desktop");
  return new Pending(client, start, ca);
}
