/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a check's standard output (crates/hmu/src/runner_checks.rs).

import { readFileSync, statSync } from "node:fs";
import { activity } from "@hitmeup/proto";

/** The end of a check's standard output, read as it grows; only its last 64 KiB kept. */
export class Tail {
  #read = 0;
  text = "";
  /** Read what is new; false: the file is over `max` bytes. */
  read(path: string, max: number): boolean {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return true;
    }
    if (size > max) return false;
    if (size <= this.#read) return true;
    try {
      this.text += readFileSync(path).subarray(this.#read, size).toString("utf8");
      this.#read = size;
    } catch {
      return true;
    }
    if (this.text.length > 64 * 1024) this.text = this.text.slice(this.text.length - 64 * 1024);
    return true;
  }
  output(extra: string): string | undefined {
    const all = [this.text.trimEnd(), extra.trimEnd()].filter((s) => s !== "").join("\n");
    return all.trim() === "" ? undefined : activity.output(all);
  }
}
