/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The pinned copy a lead reads (no Rust counterpart): every file and folder
// of it loses its write bits while the lead runs, and gets the owner's write
// bit back before the Runner removes it. Links are left alone (a chmod
// would follow them out of the tree).

import { chmodSync, existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Strip (`readOnly`) or give back the owner's write bits of everything under `dir`, `dir` too. */
export function setReadOnly(dir: string, readOnly: boolean): void {
  if (!existsSync(dir)) return;
  const walk = (p: string) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return;
    const mode = st.mode & 0o7777;
    // A folder is opened for writing before its entries and closed after them.
    if (!readOnly) chmodSync(p, mode | 0o200);
    if (st.isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
    if (readOnly) chmodSync(p, mode & ~0o222);
  };
  walk(dir);
}
