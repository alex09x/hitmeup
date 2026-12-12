/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine's `gh` login for the tests of the fake GitHub (fake-github.ts).

import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A fake `gh` program: prints the token, or fails when token is undefined. */
export function fakeGh(dir: string, token: string | undefined): string {
  const path = join(dir, "gh");
  const body =
    token === undefined
      ? '#!/bin/sh\necho "You are not logged into any GitHub hosts" >&2\nexit 1\n'
      : `#!/bin/sh\n[ "$1 $2" = "auth token" ] || exit 2\necho ${token}\n`;
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}
