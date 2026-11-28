/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// JSON shapes of store rows as the API returns them (hitmeup-server
// views.rs), with their fields in the Rust order.

import type { Account } from "@hitmeup/store/src/server/accounts.ts";
import type { Device } from "@hitmeup/store/src/server/devices.ts";
import { rfc3339 } from "./secret.ts";

export interface AccountView {
  id: string;
  username: string;
  display_name: string;
  /** Creation time, RFC 3339. */
  created_at: string;
}

export const accountView = (a: Account): AccountView => ({
  id: a.id,
  username: a.username,
  display_name: a.display_name,
  created_at: rfc3339(a.created_at),
});

export interface DeviceView {
  id: string;
  /** Name given at login. */
  name: string;
  /** Client software. */
  client: string;
  /** `cli`, `desktop` or `browser`. */
  kind: string;
  created_at: string;
  /** Last authenticated request, RFC 3339. */
  last_seen_at: string | null;
  /** Whether this is the calling device. */
  current: boolean;
}

/** View of `d`; `currentId` marks the caller's device. */
export const deviceView = (d: Device, currentId: string): DeviceView => ({
  id: d.id,
  name: d.name,
  client: d.client,
  kind: d.kind,
  created_at: rfc3339(d.created_at),
  last_seen_at: d.last_seen_at === null ? null : rfc3339(d.last_seen_at),
  current: d.id === currentId,
});

/** A project the account belongs to. */
export interface ProjectView {
  id: string;
  name: string;
  /** The account's principal id inside the project. */
  principal_id: string;
}
