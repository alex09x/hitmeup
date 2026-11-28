/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The account commands (crates/hmu/src/login.rs and commands.rs): device-code
// sign-in, which replaces an earlier login on the same server, and whoami,
// devices and logout.

import { realpathSync } from "node:fs";
import { login as auth } from "@hitmeup/client";
import { parseOrigin } from "@hitmeup/proto";
import * as creds from "./creds.ts";
import { type Env, EXIT_AUTH } from "./env.ts";
import { api, call, fail, notLoggedIn } from "./failure.ts";
import { client, config, printJson, savedLogin, session } from "./io.ts";
import * as output from "./output.ts";

export interface LoginArgs {
  server?: string;
  name?: string;
  noBrowser?: boolean;
  caFile?: string;
}

/** An absolute, existing CA path, so the saved login works from any directory. */
function absoluteCa(p: string): string {
  try {
    return realpathSync(p);
  } catch (e) {
    throw fail("client.config", `cannot use CA file ${p}: ${(e as Error).message}`);
  }
}

/** `hmu login`. */
export async function login(env: Env, json: boolean, a: LoginArgs): Promise<void> {
  let saved: creds.Credentials | undefined;
  try {
    saved = creds.load(env.configDir);
  } catch {
    saved = undefined;
  }
  const raw = a.server ?? env.var("HMU_SERVER") ?? saved?.server;
  if (raw === undefined) {
    throw fail(
      "client.no_server",
      "which server? Pass --server https://<your server> or set HMU_SERVER.",
    );
  }
  let server: string;
  try {
    server = parseOrigin(raw);
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
  // The earlier login on this same origin: its CA is reused when none is
  // given, and its device is revoked once the new login is saved.
  const previous = saved?.server === server ? saved : undefined;
  const given = a.caFile ?? env.var("HMU_CA_FILE");
  const caFile = given === undefined ? previous?.ca_file : absoluteCa(given);
  const c = client(server, caFile);
  const start = await call(auth.startLogin(c, a.name ?? env.hostname));
  env.err(
    `To sign in, open ${start.verification_url} and check that the code is ${start.user_code}.\n`,
  );
  if (!a.noBrowser && !env.openUrl(start.verification_url)) {
    env.err("(Could not open a browser; open the link yourself.)\n");
  }
  env.err("Waiting for approval…\n");
  let done: Awaited<ReturnType<typeof auth.finishLogin>>;
  try {
    done = await auth.finishLogin(c, start, (ms) => env.sleep(ms));
  } catch (e) {
    const f = api(e);
    if (f.errorCode === "auth.denied") f.message = "the login was denied in the browser.";
    if (f.errorCode === "auth.expired") f.message = "the code expired. Run `hmu login` again.";
    throw f;
  }
  const fresh: creds.Credentials = {
    server: c.server,
    token: done.token,
    device_id: done.device.id,
    username: done.account.username,
    ...(caFile === undefined ? {} : { ca_file: caFile }),
  };
  // Save first; only then retire the replaced device, so a failure here never
  // leaves the person without a working login.
  config(() => creds.save(env.configDir, fresh));
  let replaced: string | null = null;
  if (previous && previous.device_id !== fresh.device_id) {
    // The old token revokes its own device, whichever account it was.
    try {
      await c.withToken(previous.token).revokeDevice(previous.device_id);
      replaced = previous.device_id;
    } catch (e) {
      // Already revoked or expired: nothing left to retire.
      const f = api(e);
      if (f.code !== EXIT_AUTH)
        env.err(
          `Warning: could not revoke the previous device ${previous.device_id}: ${f.message}\n`,
        );
    }
  }
  if (json) {
    printJson(env, {
      server: fresh.server,
      account: done.account,
      device: done.device,
      revoked_previous: replaced,
    });
    return;
  }
  let s = `Logged in as ${done.account.username} on ${fresh.server} (device ${done.device.name}).\n`;
  if (replaced) s += `Revoked the previous device ${replaced}.\n`;
  env.out(s);
}

/** `hmu whoami`. */
export async function whoami(env: Env, json: boolean): Promise<void> {
  const { client: c } = session(env);
  const me = await call(c.me());
  if (json) printJson(env, { server: c.server, me });
  else env.out(output.whoami(me, c.server));
}

/** `hmu devices`. */
export async function devices(env: Env, json: boolean): Promise<void> {
  const { client: c } = session(env);
  const items = await call(c.devices());
  if (json) printJson(env, { items });
  else env.out(output.devices(items));
}

/** `hmu devices revoke ID`: revoking this device also logs out. */
export async function revokeDevice(env: Env, json: boolean, id: string): Promise<void> {
  const { client: c, saved } = session(env);
  await call(c.revokeDevice(id));
  const own = saved?.device_id === id;
  if (own) config(() => creds.remove(env.configDir));
  if (json) printJson(env, { revoked: id, this_device: own });
  else env.out(own ? `Revoked ${id} (this device). Logged out.\n` : `Revoked ${id}.\n`);
}

/** `hmu logout`: revoke this device's token and forget it. */
export async function logout(env: Env, json: boolean): Promise<void> {
  const saved = savedLogin(env);
  if (!saved) throw notLoggedIn();
  const c = client(saved.server, saved.ca_file).withToken(saved.token);
  try {
    await c.revokeDevice(saved.device_id);
  } catch (e) {
    // Already revoked elsewhere: forgetting it here is still right.
    const f = api(e);
    if (f.code !== EXIT_AUTH) throw f;
  }
  config(() => creds.remove(env.configDir));
  if (json) printJson(env, { logged_out: true });
  else env.out("Logged out; this device is revoked.\n");
}
