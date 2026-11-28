/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Address grammar: principals, groups, roles and direct-message sets
// (crates/hitmeup-proto/src/address.rs).

import { ApiError } from "./error.ts";
import { parseName } from "./name.ts";

/** A principal address such as `@shop/alice:s2`. */
export interface PrincipalAddress {
  project: string | null;
  name: string;
  /** A session label `s<digits>`. */
  session: string | null;
}

/** A group address such as `#shop/ops:agents[role=developer]`. */
export interface GroupAddress {
  project: string | null;
  /** The group's name; `all` for `*`. */
  name: string;
  kindFilter: "agents" | "humans" | null;
  roleFilter: string | null;
}

export type Address =
  | ({ kind: "principal" } & PrincipalAddress)
  | ({ kind: "group" } & GroupAddress)
  | { kind: "role"; name: string }
  | { kind: "dm"; members: PrincipalAddress[] };

const HINT = "Use @name, @project/name, #group, %role or dm:@a,@b. '/' separates the project.";
const syntax = (input: string, why: string) =>
  ApiError.addressSyntax(`Invalid address ${JSON.stringify(input)}: ${why}.`, HINT);

function splitProject(rest: string, input: string, allowStar: boolean): [string | null, string] {
  const slash = rest.indexOf("/");
  const project = slash < 0 ? null : parseName(rest.slice(0, slash));
  const name = slash < 0 ? rest : rest.slice(slash + 1);
  if (allowStar && name === "*") return [project, "all"];
  if (name.includes("/")) throw syntax(input, "only one '/' is allowed");
  return [project, parseName(name)];
}

/** A single `@...` principal address. */
export function parsePrincipal(input: string): PrincipalAddress {
  if (!input.startsWith("@")) throw syntax(input, "must start with '@'");
  const rest = input.slice(1);
  const at = rest.indexOf("@");
  if (at >= 0) {
    throw ApiError.addressSyntax(
      `Invalid address ${JSON.stringify(input)}: the @name@org form is not supported.`,
      `Use @${rest.slice(at + 1)}/${rest.slice(0, at)} instead.`,
    );
  }
  const colon = rest.indexOf(":");
  let body = rest;
  let session: string | null = null;
  if (colon >= 0) {
    body = rest.slice(0, colon);
    session = rest.slice(colon + 1);
    if (!/^s[0-9]+$/.test(session)) throw syntax(input, "session labels look like s1, s2");
  }
  const [project, name] = splitProject(body, input, false);
  return { project, name, session };
}

function parseGroup(input: string): GroupAddress {
  if (!input.startsWith("#")) throw syntax(input, "must start with '#'");
  let rest = input.slice(1);
  let roleFilter: string | null = null;
  const bracket = rest.indexOf("[");
  if (bracket >= 0) {
    const m = /^\[role=(.*)\]$/s.exec(rest.slice(bracket));
    if (!m) throw syntax(input, "filter must be [role=<name>]");
    roleFilter = parseName(m[1] as string);
    rest = rest.slice(0, bracket);
  }
  let body = rest;
  let kindFilter: GroupAddress["kindFilter"] = null;
  const colon = rest.indexOf(":");
  if (colon >= 0) {
    const kind = rest.slice(colon + 1);
    if (kind !== "agents" && kind !== "humans") {
      throw syntax(input, "kind filter must be :agents or :humans");
    }
    kindFilter = kind;
    body = rest.slice(0, colon);
  }
  const [project, name] = splitProject(body, input, true);
  return { project, name, kindFilter, roleFilter };
}

const samePrincipal = (a: PrincipalAddress, b: PrincipalAddress) =>
  a.project === b.project && a.name === b.name && a.session === b.session;

function parseDm(input: string): PrincipalAddress[] {
  if (!input.startsWith("dm:")) throw syntax(input, "must start with 'dm:'");
  const out: PrincipalAddress[] = [];
  for (const part of input.slice(3).split(",")) {
    const p = parsePrincipal(part.trim());
    if (!out.some((o) => samePrincipal(o, p))) out.push(p);
  }
  if (out.length > 50) throw syntax(input, "a dm has at most 50 participants");
  return out;
}

/** Any address form. */
export function parseAddress(input: string): Address {
  if (input.startsWith("@")) return { kind: "principal", ...parsePrincipal(input) };
  if (input.startsWith("#")) return { kind: "group", ...parseGroup(input) };
  if (input.startsWith("%")) return { kind: "role", name: parseName(input.slice(1)) };
  if (input.startsWith("dm:")) return { kind: "dm", members: parseDm(input) };
  throw syntax(input, "unknown address form");
}

/** A chat spec: a bare group address (no filters) or a `dm:` form. */
export function parseChat(input: string): Address {
  const a = parseAddress(input);
  if (a.kind === "group" && (a.kindFilter !== null || a.roleFilter !== null)) {
    throw syntax(input, "a chat cannot have filters");
  }
  if (a.kind === "group" || a.kind === "dm") return a;
  throw syntax(input, "a chat is a #group or a dm:@a,@b");
}
