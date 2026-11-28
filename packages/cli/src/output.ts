/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Text rendering of replies (crates/hmu/src/output.rs).

import type { Device, Me } from "@hitmeup/client";

/** `hmu whoami` as text. */
export function whoami(me: Me, server: string): string {
  const a = me.account;
  const d = me.device;
  const projects = me.projects.length === 0 ? "none" : me.projects.map((p) => p.name).join(", ");
  return `${a.username} (${a.display_name}) on ${server}\ndevice: ${d.name} [${d.kind}] ${d.id}\nprojects: ${projects}\n`;
}

/** Rows as an aligned table: columns padded to their widest cell, two spaces apart. */
export function table(rows: readonly (readonly string[])[]): string {
  const widths: number[] = [];
  for (const r of rows) {
    r.forEach((c, i) => {
      widths[i] = Math.max(widths[i] ?? 0, [...c].length);
    });
  }
  const pad = (c: string, w: number) => c + " ".repeat(w - [...c].length);
  return rows
    .map(
      (r) =>
        `${r
          .map((c, i) => (i + 1 === r.length ? c : `${pad(c, widths[i] ?? 0)}  `))
          .join("")
          .trimEnd()}\n`,
    )
    .join("");
}

/** `hmu devices` as an aligned table; `*` marks this device. */
export const devices = (items: readonly Device[]) =>
  table([
    [" ", "ID", "NAME", "KIND", "LAST SEEN"],
    ...items.map((d) => [d.current ? "*" : " ", d.id, d.name, d.kind, d.last_seen_at ?? "never"]),
  ]);
