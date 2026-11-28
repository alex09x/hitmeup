#!/usr/bin/env bun
/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desktop app's network process (crates/hitmeup-desktop src/main.rs and
// bridge.rs's thread): started by the window's shell, it reads one JSON
// message a line on stdin and writes one a line on stdout. The session is
// kept in $HITMEUP_DESKTOP_DIR, else ~/.config/hitmeup-desktop. When stdin
// closes (the window is gone) it stops.

import { session } from "@hitmeup/desktop-core";
import type { FromHost, ToHost } from "../host.ts";
import { HostSide } from "./host-side.ts";

const write = (m: FromHost) => process.stdout.write(`${JSON.stringify(m)}\n`);

const dir = session.defaultDir((k) => process.env[k]);
let host: HostSide;
try {
  host = new HostSide(dir, write);
} catch (e) {
  write({ k: "stopped", why: (e as Error).message });
  process.exit(1);
}
// Minutes east of UTC here.
write(host.hello(-new Date().getTimezoneOffset(), process.platform));

// Bun reads stdin a line at a time through the console.
for await (const raw of console) {
  const line = raw.trim();
  if (line === "") continue;
  try {
    host.handle(JSON.parse(line) as ToHost);
  } catch (e) {
    process.stderr.write(`hitmeup-net: ${(e as Error).message}\n`);
  }
}
host.close();
process.exit(0);
