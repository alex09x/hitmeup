/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Runners in tests (hitmeup-server tests/common/board.rs, its Run part).

import { code, create, type Device, enroll, key, session } from "./agent.ts";
import { building, get, go, post, seat, send, site, ticket } from "./board.ts";
import { type Json, ok, type Team } from "./team.ts";

/** Repository `web` and its check profile `web` (`true`), set by alex; the profile. */
export async function webProfile(t: Team): Promise<Json> {
  const repo = {
    url: "/srv/git/web.git",
    base: "main",
    author: { name: "Test Owner", email: "owner@example.org" },
  };
  await ok(send(t, "PUT", t.alex, "/repos/web", repo));
  return ok(send(t, "PUT", t.alex, "/profiles/web", { repo: "web", checks: [["true"]] }));
}

/** An agent `name` with the `builder` role and a seat in #ops, one device enrolled and allowed to run. */
export async function runnerDevice(t: Team, name: string, seed: number): Promise<Device> {
  await ok(create(t, t.alex, { name, roles: ["builder"] }));
  const c = await code(t, t.alex, name);
  const d = await enroll(t.srv, t.name, name, c, key(seed));
  await seat(t, name);
  await ok(send(t, "PUT", t.alex, `/runners/${name}/${d.device_id}`, {}));
  return d;
}

/** A new session of device `d`: its token. */
export const tokenOf = async (t: Team, d: Device) => String((await session(t.srv, d)).token);

/** [`runnerDevice`]: its session token and device id. */
export async function runner(t: Team, name: string, seed: number): Promise<[string, string]> {
  const d = await runnerDevice(t, name, seed);
  return [await tokenOf(t, d), d.device_id];
}

/** What a machine allowed: repository `web` and `profile` as given. */
export const allowed = (profile: Json) => [
  {
    repo: "web",
    url: "/srv/git/web.git",
    base: "main",
    profile: profile.name,
    rev: profile.rev,
    sha256: profile.sha256,
  },
];

/** Claim as `who` with `k`. */
export const claim = (t: Team, who: string, k: string, list: unknown) =>
  post(t, who, "/runs/claim", { key: k, machine: "studio", allowed: list });

/** `site` in Building with Ticket site#1 (profile `web`) Ready; the profile. */
export async function ready(t: Team): Promise<Json> {
  await site(t);
  await building(t);
  const profile = await webProfile(t);
  await ticket(t, { title: "Write the page", criteria: ["it opens"], profile: "web" });
  // A Ticket made in a building Request is Ready already.
  if ((await get(t, t.alex, "/requests/site/tickets/1")).state !== "ready")
    await ok(go(t, t.alex, 1, "ready"));
  return profile;
}

/** The end of `run` with key `k`: a result whose one check exits `exit`. */
export const endBody = (run: Json, k: string, exit: number): Json => ({
  fence: run.fence,
  key: k,
  result: {
    base_sha: "a".repeat(40),
    head_sha: "b".repeat(40),
    ref: run.ref,
    checks: [{ argv: ["true"], exit, secs: 0.1 }],
  },
});

/** End `run` as `who`: with one check that exits `exit`. */
export const end = (t: Team, who: string, run: Json, k: string, exit: number) =>
  post(t, who, `/runs/${String(run.id)}/end`, endBody(run, k, exit));

/** Renew the claim of `run` as `who`. */
export const renew = (t: Team, who: string, run: Json) =>
  post(t, who, `/runs/${String(run.id)}/renew`, { fence: run.fence });
