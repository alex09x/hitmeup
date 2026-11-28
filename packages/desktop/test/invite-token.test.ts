/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An invite token is found in its link (crates/hitmeup-desktop
// tests/projects_board.rs an_invite_token_is_found_in_its_link): a link with
// a query or a fragment, a trailing slash, the bare token; nothing at all.

import { expect, test } from "bun:test";
import { inviteToken } from "../src/net/projects.ts";

test("an invite token is found in its link", () => {
  expect(inviteToken(" https://h.example/invite/inv_ABC?x=1#y ")).toBe("inv_ABC");
  expect(inviteToken("https://h.example/invite/inv_ABC/")).toBe("inv_ABC");
  expect(inviteToken("inv_ABC")).toBe("inv_ABC");
  expect(inviteToken("   ")).toBeUndefined();
});
