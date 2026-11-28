/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A step of the Rust store that this port does not have yet. It fails
// loudly instead of skipping what Rust does there; each one goes when its
// module is ported.

/** Throw: `what` is not ported yet. */
export function notPorted(what: string): never {
  throw new Error(`not ported yet: ${what}`);
}
