/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Mentions in free text (crates/hitmeup-proto/src/mention.rs).

import { parseName } from "./name.ts";

export type Mention =
  | { kind: "principal"; project: string | null; name: string }
  | { kind: "role"; name: string };

/** A token is `[A-Za-z0-9_-]` with at most one `/`; anything else ends it. */
const TOKEN_END = /[^A-Za-z0-9_\-/]/;

/**
 * A mention may start after a character that cannot be part of a word, an
 * e-mail local part or another mention: `@a,@b`, `**@a**` and `[@a]` mention,
 * `bob@example.com` and `50%dev` do not.
 */
const startBoundary = (prev: string | undefined) =>
  prev === undefined || !/[\p{L}\p{N}_\-.+/@%]/u.test(prev);

/** Fenced and inline code replaced by spaces. */
function stripCode(body: string): string {
  let out = "";
  let rest = body;
  while (rest !== "") {
    if (rest.startsWith("```")) {
      const end = rest.indexOf("```", 3);
      rest = end < 0 ? "" : rest.slice(end + 3);
      out += " ";
    } else if (rest.startsWith("`")) {
      const end = rest.indexOf("`", 1);
      if (end < 0) {
        out += "`";
        rest = rest.slice(1);
      } else {
        rest = rest.slice(end + 1);
        out += " ";
      }
    } else {
      const c = String.fromCodePoint(rest.codePointAt(0) as number);
      out += c;
      rest = rest.slice(c.length);
    }
  }
  return out;
}

const tryName = (s: string) => {
  try {
    return parseName(s);
  } catch {
    return undefined;
  }
};

function parseToken(tok: string): Mention | undefined {
  if (tok.startsWith("%")) {
    const name = tryName(tok.slice(1));
    return name === undefined ? undefined : { kind: "role", name };
  }
  const r = tok.slice(1);
  const slash = r.indexOf("/");
  const project = slash < 0 ? null : tryName(r.slice(0, slash));
  if (project === undefined) return undefined;
  const name = tryName(slash < 0 ? r : r.slice(slash + 1));
  return name === undefined ? undefined : { kind: "principal", project, name };
}

const sameMention = (a: Mention, b: Mention) =>
  a.kind === b.kind &&
  a.name === b.name &&
  (a.kind === "role" || a.project === (b as typeof a).project);

/** The mentions of `body`, each once, in the order they first appear. */
export function parseMentions(body: string): Mention[] {
  const chars = [...stripCode(body)];
  const out: Mention[] = [];
  for (const [i, c] of chars.entries()) {
    if ((c === "@" || c === "%") && startBoundary(chars[i - 1])) {
      const tail = chars.slice(i + 1).join("");
      const end = tail.search(TOKEN_END);
      const m = parseToken(c + (end < 0 ? tail : tail.slice(0, end)));
      if (m && !out.some((o) => sameMention(o, m))) out.push(m);
    }
  }
  return out;
}
