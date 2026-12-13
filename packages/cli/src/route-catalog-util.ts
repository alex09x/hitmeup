/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Small helpers of the catalog's choice (route-catalog.ts).

import type { Agent, Effort } from "@hitmeup/proto";
import { usable } from "./route-gone.ts";

/** The host of an endpoint, for the record of where the work text went. */
export function urlHost(url: string): string | undefined {
  const i = url.indexOf("://");
  if (i < 0) return undefined;
  let host = url.slice(i + 3).split(/[/?#]/)[0] ?? "";
  const atSign = host.lastIndexOf("@");
  if (atSign >= 0) host = host.slice(atSign + 1);
  return host === "" ? undefined : host;
}

/** The effort `want` as the agent offers it: itself when on, else the nearest (medium first). */
export const effortFor = (a: Agent, want: Effort) =>
  a.efforts.includes(want)
    ? want
    : (["medium", "low", "high"] as Effort[]).find((e) => a.efforts.includes(e));

/** The fallback of a candidate: its fallback model when on, else its first that is. */
export function fallback(a: Agent): string {
  const on = (id: string) => a.models.some((m) => usable(a.name, m) && m.id === id);
  if (a.fallback_model !== undefined && a.fallback_model !== null && on(a.fallback_model))
    return a.fallback_model;
  return a.models.find((m) => usable(a.name, m))?.id ?? "";
}
