/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// End-to-end test of the issue flow (external). The cases need the CLI's worker,
// runner and Queue, and the CLI package depends on this one, so they live in
// packages/cli/test/issues-external.cases.ts and are loaded here by a computed
// path (a literal import would make the two packages depend on each other).

export {};
await import(["..", "..", "cli", "test", "issues-external.cases.ts"].join("/"));
