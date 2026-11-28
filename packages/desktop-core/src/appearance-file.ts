/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The appearance kept on this device (crates/hitmeup-desktop-core/src/
// appearance.rs): one small file in the device's directory; a missing or
// unreadable file is dark. Files: the network side's, never the window's.

import { files } from "@hitmeup/client";
import { APPEARANCE, type Appearance, parse } from "./appearance.ts";

/** The appearance kept in `dir`; dark if none can be read. */
export function load(dir: string): Appearance {
  try {
    return parse(files.loadJson(dir, APPEARANCE)) ?? "dark";
  } catch {
    return "dark";
  }
}

/** Keep `a` in `dir` (written whole: the last choice wins). */
export function save(dir: string, a: Appearance): void {
  files.createDir(dir);
  files.save(dir, APPEARANCE, JSON.stringify(a));
}
