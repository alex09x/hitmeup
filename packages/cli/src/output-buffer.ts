/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The output of a program that is kept in the worker's pipes, read as one
// buffer on every tick of the observer. The bytes live in one buffer that grows
// by doubling, so appending is amortized constant and a read is a view of the
// bytes so far, never a copy: the work over a whole Run is linear in its output
// whatever the number of ticks.

export class OutputBuffer {
  #bytes = Buffer.allocUnsafe(64 * 1024);
  #length = 0;

  /** Append `chunk`. A view returned before stays valid: its bytes are never rewritten. */
  push(chunk: Uint8Array): void {
    const need = this.#length + chunk.length;
    if (need > this.#bytes.length) {
      let size = this.#bytes.length;
      while (size < need) size *= 2;
      const grown = Buffer.allocUnsafe(size);
      this.#bytes.copy(grown, 0, 0, this.#length);
      this.#bytes = grown;
    }
    this.#bytes.set(chunk, this.#length);
    this.#length = need;
  }

  /** The bytes so far, as a view on the buffer (no copy). */
  view(): Buffer {
    return this.#bytes.subarray(0, this.#length);
  }
}
