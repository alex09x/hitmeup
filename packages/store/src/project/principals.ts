/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Principals of a project (hitmeup-store project/principals.rs; the rest
// of the module comes with the principal queries).

/** SQL: a principal of a local kind (may hold a seat, tokens, rights). */
export const LOCAL = "kind IN ('human','agent','service')";
