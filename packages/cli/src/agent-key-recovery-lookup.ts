/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { readKey, SECURITY } from "./agent-key.ts";
import { type KeyCleanup, matchesKey } from "./agent-key-cleanup.ts";
import { agentOf, loadCatalog } from "./worker-catalog.ts";

/** Undefined is a retryable lookup failure; null is a confirmed unavailable launch key. */
export async function launchKey(
  config: string,
  record: KeyCleanup,
  security = SECURITY,
): Promise<string | null | undefined> {
  const catalog = loadCatalog(config);
  if (catalog === undefined) return;
  const setting = agentOf(catalog, record.agent)?.api_key;
  if (setting?.keychain !== record.service) return null;
  const key = await readKey(security, record.service);
  if (typeof key === "string") return matchesKey(record, key) ? key : null;
  return key.refused === "unavailable" ? undefined : null;
}
