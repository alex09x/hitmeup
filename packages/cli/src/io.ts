/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The signed-in client and the output of a command
// (crates/hmu/src/commands_io.rs).

import { Client, ClientError } from "@hitmeup/client";
import * as creds from "./creds.ts";
import type { Env } from "./env.ts";
import { fail, notLoggedIn } from "./failure.ts";

export const VERSION = "0.1.0";
export const CLIENT_NAME = `hmu/${VERSION}`;

/** A client for `server` with an optional extra root CA. */
export function client(server: string, caFile?: string): Client {
  try {
    return new Client(
      server,
      caFile === undefined ? { clientName: CLIENT_NAME } : { clientName: CLIENT_NAME, caFile },
    );
  } catch (e) {
    if (e instanceof ClientError) throw fail(e.code, e.message);
    throw e;
  }
}

/** The saved login; a damaged file is a config failure. */
export function savedLogin(env: Env): creds.Credentials | undefined {
  try {
    return creds.load(env.configDir);
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
}

/** The signed-in client: $HMU_TOKEN with $HMU_SERVER, else the saved login. */
export function session(env: Env): { client: Client; saved: creds.Credentials | undefined } {
  const token = env.var("HMU_TOKEN");
  const server = env.var("HMU_SERVER");
  if (token !== undefined && server !== undefined) {
    return { client: client(server, env.var("HMU_CA_FILE")).withToken(token), saved: undefined };
  }
  const saved = savedLogin(env);
  if (!saved) throw notLoggedIn();
  return { client: client(saved.server, saved.ca_file).withToken(saved.token), saved };
}

/** One JSON line to stdout. */
export const printJson = (env: Env, v: unknown) => env.out(`${JSON.stringify(v)}\n`);

/** Run a file operation; its error is a config failure. */
export function config<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
}
