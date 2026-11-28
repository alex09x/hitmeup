/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Federation test helpers (hitmeup-server tests/common/links.rs): a team on
// a server that really listens (its public URL is where it listens, and it
// may call loopback, as the Rust TestServer), link invites and accepts, and
// a project's `/fed/v1` API called signed with any key.

import { type Limits, ulid } from "@hitmeup/proto";
import { type Link, links } from "@hitmeup/store/src/project/links.ts";
import { newEgress } from "../src/egress.ts";
import { sign } from "../src/fed/sig.ts";
import { getProjectDb } from "../src/projects.ts";
import { websocket } from "../src/stream-socket.ts";
import { type TestServer, testServer } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

/** A peer project id, a fake one, a stranger and a peer link id. */
export const PEER = "01JPEER0000000000000000000";
export const FAKE = "01JFAKE0000000000000000000";
export const STRANGER = "01JSTRANGER000000000000000";
export const PEER_LINK = "01JB1NK0000000000000000000";

/** Make `srv` listen on loopback with its public URL there (or `publicUrl`, a proxy in front), calling loopback IPv4 only. */
export function listenFed(srv: TestServer, publicUrl?: string): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: srv.app.fetch, websocket });
  srv.onStop(() => server.stop(true));
  const url = `http://127.0.0.1:${server.port}`;
  srv.state.config.public_url = publicUrl ?? url;
  srv.state.egress = newEgress(["127.0.0.0/8"]);
  return url;
}

/** The team `name` on a listening server (see listenFed), with message `limits` changed if given; `url` is where it listens. */
export async function fedTeam(
  name = "shop",
  opts: { publicUrl?: string; limits?: Partial<Limits> } = {},
): Promise<Team & { url: string }> {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, ...opts.limits };
  const url = listenFed(srv, opts.publicUrl);
  const t = await team(srv, name);
  return { ...t, url };
}

/** `POST /v1/projects/{name}/links/invites` as `who`. */
export const inviteReq = (t: Team, who: string, body: unknown) =>
  call(t.srv, "POST", `/v1/projects/${t.name}/links/invites`, who, body);

/** A fresh invite code. */
export const invite = async (t: Team, who: string, body: unknown = {}) =>
  String((await ok(inviteReq(t, who, body))).code);

/** `POST /v1/projects/{name}/links` as alex. */
export const accept = (t: Team, body: unknown) =>
  call(t.srv, "POST", `/v1/projects/${t.name}/links`, t.alex, body);

/** The listed links. */
export const listed = async (t: Team) =>
  ((await ok(t.get(t.alex, `/v1/projects/${t.name}/links`))).items ?? []) as Json[];

/** The first stored link. */
export function linkOf(t: Team): Link {
  const l = links(getProjectDb(t.srv.state.projects, t.pid))[0];
  if (l === undefined) throw new Error("no link");
  return l;
}

/** POST `body` to `t`'s `/fed/v1/{pid}/{what}`, signed as `keyId`. */
export function fed(
  t: Team,
  what: string,
  body: unknown,
  keyId: string,
  seed: Uint8Array,
): Promise<Response> {
  const path = `/fed/v1/${t.pid}/${what}`;
  const bytes = JSON.stringify(body);
  const at = Math.floor(t.srv.clock.nowMs() / 1000);
  const headers = sign(
    { method: "POST", uri: `${t.srv.state.config.public_url}${path}`, body: bytes },
    keyId,
    seed,
    at,
    60,
    ulid(),
  );
  return t.srv.send(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: bytes,
  });
}

/** POST unsigned JSON to `t`'s `/fed/v1/{pid}/{what}`. */
export const unsigned = (t: Team, what: string, body: unknown) =>
  t.srv.send(`/fed/v1/${t.pid}/${what}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
