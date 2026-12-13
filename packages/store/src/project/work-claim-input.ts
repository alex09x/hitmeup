/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a claim of a Ticket carries (hitmeup-store
// project/work_claim_input.rs).

import type { Provider } from "@hitmeup/proto";

/** What the owner of a machine allowed there: a repository by its address and base, a check profile by its revision and digest. */
export interface Allowed {
  repo: string;
  url: string;
  base: string;
  profile: string;
  rev: number;
  sha256: string;
}

/** A claim of one Ticket. */
export interface Claim {
  /** The id of the Run, if this claim makes one. */
  run_id: string;
  /** The caller's key for this claim. */
  key: string;
  /** The original claim inputs, as a canonical SHA-256 digest. */
  digest: Uint8Array;
  /** The Runner's session (its device decides the mode). */
  session_id: string;
  machine: string | null;
  provider: Provider | null;
  allowed: readonly Allowed[];
  contained: boolean;
  catalog_review?: boolean;
  /** How long the claim holds without a renewal, ms. */
  lease_ms: number;
  body_chars: number;
}
