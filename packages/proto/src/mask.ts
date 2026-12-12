/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Hide what looks like a secret in a one-line text that people will read: a
// command line or a URL in a Run's activity (crates/hitmeup-proto/src/mask.rs).
// The rule is conservative and works word by word; a masked part becomes
// `***`. Masking twice gives the same text.

export const MASK = "***";

const registered = new Map<string, number>();
let exact: RegExp | undefined;

/** Keep a secret in memory until every caller that registered it has forgotten it. */
export function registerSecret(value: string): boolean {
  if (value === "") return false;
  const count = registered.get(value) ?? 0;
  registered.set(value, count + 1);
  if (count === 0) exact = undefined;
  return true;
}

export function forgetSecret(value: string): void {
  const count = registered.get(value);
  if (count === undefined) return;
  if (count > 1) registered.set(value, count - 1);
  else {
    registered.delete(value);
    exact = undefined;
  }
}

export const hasRegisteredSecrets = (): boolean => registered.size > 0;

/** Mask literal values without changing the surrounding text or its line breaks. */
export function maskRegistered(text: string): string {
  if (!hasRegisteredSecrets()) return text;
  if (exact === undefined) {
    const literals = [...registered.keys()]
      .sort((a, b) => b.length - a.length)
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    // Look ahead so a match can overlap another value without exposing its remainder.
    exact = new RegExp(`(?=(${literals}))`, "g");
  }
  let out = "";
  let end = 0;
  for (const match of text.matchAll(exact)) {
    const at = match.index;
    if (at >= end) out += text.slice(end, at) + MASK;
    end = Math.max(end, at + (match[1]?.length ?? 0));
  }
  return out + text.slice(end);
}

/** The shortest run of base64 or hex characters taken for a key. */
const LONG = 40;

const SECRET_WORDS = [
  "key",
  "token",
  "secret",
  "password",
  "passwd",
  "authorization",
  "auth",
  "credential",
  "cookie",
];
const SCHEMES = new Set(["bearer", "basic", "token", "digest"]);

/** Lower case for ASCII letters only, as Rust's to_ascii_lowercase. */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** `s` without the characters of `set` at both ends. */
function trimSet(s: string, set: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && set.includes(s[a] as string)) a++;
  while (b > a && set.includes(s[b - 1] as string)) b--;
  return s.slice(a, b);
}

/** A name that marks the next value (or its own value) as a secret. */
const secretName = (name: string) => {
  const n = asciiLower(trimSet(name, "\"'-:"));
  return SECRET_WORDS.some((w) => n.includes(w));
};

const scheme = (word: string) => SCHEMES.has(asciiLower(trimSet(word, "\"'")));

/** The first index in `s` of a character of `set`, or -1. */
function findAny(s: string, set: string, from = 0): number {
  for (let i = from; i < s.length; i++) if (set.includes(s[i] as string)) return i;
  return -1;
}

/** `user:pass@` and `?query` of a URL inside `word`. */
function url(word: string): string {
  const at = word.indexOf("://");
  if (at < 0) return word;
  const head = word.slice(0, at + 3);
  const rest = word.slice(at + 3);
  const cut = findAny(rest, "/?#\"'");
  const end = cut < 0 ? rest.length : cut;
  let host = rest.slice(0, end);
  let tail = rest.slice(end);
  const userinfo = host.lastIndexOf("@");
  if (userinfo >= 0) host = `${MASK}@${host.slice(userinfo + 1)}`;
  const q = tail.indexOf("?");
  if (q >= 0) {
    const stop = findAny(tail, "#\"'", q);
    tail = `${tail.slice(0, q)}?${MASK}${stop < 0 ? "" : tail.slice(stop)}`;
  }
  return head + host + tail;
}

/** `name=value` with a secret name. */
function assignment(word: string): string {
  const eq = word.indexOf("=");
  if (eq < 0) return word;
  const name = word.slice(0, eq);
  const value = word.slice(eq + 1);
  if (!secretName(name) || value === "" || value === MASK) return word;
  const quote = /^["']*/.exec(value)?.[0] ?? "";
  return `${name}=${quote}${MASK}${quote}`;
}

/** JSON pairs `"name":"value"` with a secret name inside one word: the value becomes `"***"`. */
function jsonPairs(word: string): string {
  let out = "";
  let rest = word;
  for (;;) {
    const start = rest.indexOf('"');
    if (start < 0) break;
    const after = rest.slice(start + 1);
    const end = after.indexOf('"');
    if (end < 0) break;
    const name = after.slice(0, end);
    const tail = after.slice(end + 1);
    const quoted = rest.slice(0, start + end + 2);
    if (!tail.startsWith(':"')) {
      out += quoted;
      rest = tail;
      continue;
    }
    // The value runs to the next quote that is not escaped.
    const value = tail.slice(2);
    let close = -1;
    let escaped = false;
    for (let i = 0; i < value.length; i++) {
      const c = value[i];
      if (c === "\\" && !escaped) escaped = true;
      else if (c === '"' && !escaped) {
        close = i;
        break;
      } else escaped = false;
    }
    if (close < 0) break;
    out += `${quoted}:"${secretName(name) && close > 0 ? MASK : value.slice(0, close)}"`;
    rest = value.slice(close + 1);
  }
  return out + rest;
}

/** Runs of 40 or more base64 or hex characters with a digit. */
const longRuns = (word: string) =>
  word.replace(/[A-Za-z0-9+_\-=]+/g, (run) =>
    run.length >= LONG && /[0-9]/.test(run) ? MASK : run,
  );

/** `s` with each secret-looking part replaced by MASK. */
export function mask(s: string): string {
  const words = maskRegistered(s).split(/\s+/u).filter(Boolean);
  const out: string[] = [];
  let hideNext = 0;
  for (const [i, w] of words.entries()) {
    if (hideNext > 0) {
      hideNext -= 1;
      // `Authorization: Bearer x` hides the scheme's value too.
      if (scheme(w)) {
        hideNext = 1;
        out.push(w);
      } else {
        out.push(MASK);
      }
      continue;
    }
    const bare = trimSet(w, "\"'");
    const lower = asciiLower(bare);
    // `bearer X`, `Authorization: X`, `-H 'X-Api-Key: X'`.
    if ((scheme(w) && i > 0) || lower === "bearer") {
      hideNext = i + 1 < words.length && lower !== "token" ? 1 : 0;
    }
    if (bare.endsWith(":") && secretName(bare)) hideNext = 1;
    out.push(longRuns(assignment(url(jsonPairs(w)))));
  }
  return out.join(" ");
}
