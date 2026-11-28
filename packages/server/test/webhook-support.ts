/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Webhook test helpers: a real receiver on loopback, a team whose server
// opens loopback IPv4 to webhooks (as the Rust TestServer), and one delivery
// pass (start the due workers, wait for them).

import { newEgress } from "../src/egress.ts";
import { deliverDue, settled } from "../src/webhooks/deliver.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

export const PATH = "/v1/projects/shop/webhooks";

/** What a receiver got: headers (lower case) and body. */
export interface Seen {
  headers: Record<string, string>;
  body: string;
}

/** A receiver on 127.0.0.1: answers `status()` after `gate()` (if any); what it got, counted as each request arrives. */
export function receiver(status: () => number, gate?: () => Promise<void>) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k] = v;
      });
      seen.push({ headers, body: await req.text() });
      if (gate !== undefined) await gate();
      return new Response(null, { status: status(), headers: { location: "http://127.0.0.1:1/" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/hook`, seen, stop: () => server.stop(true) };
}

/** A gate that holds requests until opened. */
export function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { wait: () => opened, open: () => open() };
}

/** The `shop` team on a server that opens loopback IPv4 to webhooks. */
export async function hookTeam(): Promise<Team> {
  const t = await team();
  t.srv.state.egress = newEgress(["127.0.0.0/8"]);
  return t;
}

/** One delivery pass: start the due workers and wait until they end. */
export async function pass(t: Team): Promise<void> {
  deliverDue(t.srv.state);
  await settled(t.srv.state);
}

/** Create a webhook on #ops as `token`. */
export const create = (t: Team, token: string, url: string, name = "ci") =>
  ok(call(t.srv, "POST", PATH, token, { name, url, chat: "#ops" }));

/** The listed webhooks. */
export const hooks = async (t: Team) => ((await ok(t.get(t.alex, PATH))).items ?? []) as Json[];

/** One listed webhook. */
export async function stateOf(t: Team, id: string): Promise<Json> {
  const w = (await hooks(t)).find((x) => x.id === id);
  if (w === undefined) throw new Error(`no webhook ${id}`);
  return w;
}

/** Wait (real time) until `f` holds. */
export async function until(f: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await f()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out: ${what}`);
}
