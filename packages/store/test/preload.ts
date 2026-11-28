/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Loaded before every test file (bunfig.toml): a test's new database is a
// copy of one that is migrated already, as the Rust TestServer does
// (template.rs). Without it every server.db and project.db of a test ran all
// the migrations again: most of a store test's time, and the 5 s timeouts of
// the A2A tests under load.

import { copiesForTests } from "../src/template.ts";

copiesForTests();
