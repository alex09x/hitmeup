/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Spaces theme (crates/hitmeup-desktop src/theme.rs): dark (graphite
// surfaces, the project's tint, pink only for what is for you) or light (the
// same roles on light surfaces; a darker tint and pink so text on them
// reads). The window draws it as CSS variables, `--hmu-<role>`.

/** Each role's colour, dark then light. */
export const ROLES = {
  bg: ["#0E1014", "#F6F7F9"],
  rail: ["#0A0C0F", "#ECEEF2"],
  sidebar: ["#12151B", "#FFFFFF"],
  border: ["#1D212A", "#DDE1E7"],
  text: ["#E7E9EE", "#1A1D24"],
  soft: ["#C3C8D2", "#3A404C"],
  muted: ["#9AA3B2", "#5B6372"],
  dim: ["#8B93A3", "#5B6372"],
  tint: ["#3FB8AF", "#1F7F78"],
  "on-tint": ["#08201E", "#FFFFFF"],
  accent: ["#7FD8CF", "#0F6F68"],
  selected: ["#1C2A2E", "#E1F3F1"],
  chip: ["#1C2030", "#ECEEF2"],
  field: ["#151922", "#FFFFFF"],
  "field-border": ["#3A4250", "#A9B0BC"],
  "for-you-bg": ["#2A1420", "#FCE4EE"],
  "for-you-text": ["#FFB3D1", "#9C1F4E"],
  "for-you-row": ["#24121B", "#FDEEF4"],
  pink: ["#FF5FA2", "#C2255C"],
  service: ["#FFC46B", "#7A4A00"],
  "service-bg": ["#2A2418", "#F6E7CC"],
  violet: ["#8B7CF6", "#4B3BA8"],
  amber: ["#F5A83B", "#7A4A00"],
  scrim: ["#05060ACC", "#1A1D2466"],
} as const satisfies Record<string, readonly [string, string]>;

export type Role = keyof typeof ROLES;

/** The colour of `role`, light or dark. */
export function colour(role: Role, light: boolean): string {
  return ROLES[role][light ? 1 : 0];
}

/** A monospace font the system has (code in messages). */
export function mono(platform: string): string {
  if (platform === "darwin") return "Menlo";
  if (platform === "win32") return "Consolas";
  return "DejaVu Sans Mono";
}

/** The `:root` rule that sets every role, light or dark. */
export function themeCss(light: boolean, platform: string): string {
  const vars = (Object.keys(ROLES) as Role[]).map((r) => `--hmu-${r}:${colour(r, light)};`);
  return `:root{${vars.join("")}--hmu-mono:${mono(platform)},monospace;color-scheme:${light ? "light" : "dark"};}`;
}

/** Draw `doc` light or dark from now on. */
export function setLight(doc: Document, light: boolean, platform: string): void {
  let style = doc.getElementById("hmu-theme");
  if (style === null) {
    style = doc.createElement("style");
    style.id = "hmu-theme";
    doc.head.append(style);
  }
  style.textContent = themeCss(light, platform);
  doc.documentElement.dataset.theme = light ? "light" : "dark";
}
