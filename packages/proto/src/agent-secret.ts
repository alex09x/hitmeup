/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What in a command argument names or holds a credential
// (crates/hitmeup-proto/src/agent-secret.rs). An agent signs in itself on the
// machine, so no argument passes a value under an option whose name says
// secret, and none looks like a key. Any other value is not guessed at. The
// web page keeps the same rules.

/** The whole words that make an option's name say secret, split on - and _. */
const WORDS = new Set([
  "token",
  "secret",
  "key",
  "password",
  "passwd",
  "credential",
  "auth",
  "bearer",
]);

/** What the known credentials of services begin with, as written. */
const PREFIXES = [
  "sk-",
  "sk_",
  "pk_",
  "rk_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "glpat-",
  "xox",
  "xapp-",
  "AKIA",
  "AIza",
  "eyJ",
  "npm_",
  "hf_",
  "pypi-",
  "shpat_",
  "ya29.",
  "dop_v1_",
];

/** The shortest run of letters and digits taken for a random key. */
const OPAQUE = 32;

/** An option name that says secret (`--client-secret`, `--my_github_token`). */
export function secretName(name: string): boolean {
  return name.startsWith("-") && name.split(/[-_]/).some((t) => WORDS.has(t.toLowerCase()));
}

/** A value that looks like a key: a known key's start, or 32+ letters and digits. */
export function keyValue(v: string): boolean {
  const random = v.length >= OPAQUE && /^[A-Za-z0-9]+$/.test(v);
  return random || PREFIXES.some((p) => v.startsWith(p));
}
