/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The checks of a train's successful release report (no Rust counterpart):
// the tag matches the version, and the CHANGELOG section names the code of
// every member Request as a whole word.
//
// Tag match for version V: the tag is V, or `v`+V, or a package name followed
// by `-`, `/` or `@`, then an optional `v`, then V. A package name may start
// with `@`; its parts (split at `/` and `-`) start with a letter, contain no
// dot and are not `v` followed by a digit. For V=1.4.0, `1.4.0`, `v1.4.0`,
// `app-v1.4.0`, `web/1.4.0` and `@scope/pkg@1.4.0` match; `v2.0.0-1.4.0`,
// `2.0.0-1.4.0`, `v2-1.4.0` and `1.4.0-rc1` do not.

/** Whether `name` is a package name: see the file's comment. */
function packageName(name: string): boolean {
  const bare = name.startsWith("@") ? name.slice(1) : name;
  if (bare === "") return false;
  return bare.split(/[/-]/).every((p) => /^[A-Za-z][^.@\s]*$/.test(p) && !/^v\d/.test(p));
}

/** Whether `tag` is a tag of version `version`. */
export function tagMatchesVersion(tag: string, version: string): boolean {
  if (version === "") return false;
  if (tag === version || tag === `v${version}`) return true;
  if (!tag.endsWith(version)) return false;
  let head = tag.slice(0, tag.length - version.length);
  if (head.endsWith("v")) {
    // `app-v1.4.0`: the `v` before the version; `appv1.4.0` has no separator and does not match.
    const before = head.slice(0, -1);
    if (/[-/@]$/.test(before)) head = before;
  }
  if (!/[-/@]$/.test(head)) return false;
  return packageName(head.slice(0, -1));
}

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A character that continues a word around a code: `r3` is not named by `r30`, `xr3` or `r3-x`. */
const WORD = "[\\p{L}\\p{N}_-]";

/** The Request codes of `codes` that `changelog` does not name as a whole word. */
export function missingCodes(changelog: string, codes: string[]): string[] {
  return codes.filter(
    (code) => !new RegExp(`(?<!${WORD})${literal(code)}(?!${WORD})`, "iu").test(changelog),
  );
}
