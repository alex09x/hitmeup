/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project's settings (crates/hitmeup-desktop-core/src/settings.rs),
// without a window: "Messages and files" as the server has it
// (`GET …/retention` and `GET …/style`) and as the person edits it, what
// changed (only those fields are sent), whether it may be saved, and the
// choices offered. The server decides again: only owners and admins change
// these.

import { at } from "./live-rows.ts";

/** The lifetimes offered (the server's own value is offered too). */
export const LIFETIMES = ["forever", "365d", "180d", "90d", "30d", "7d", "1d"];

/** The languages offered for agent messages (`""`: not set). */
export const LOCALES: [string, string][] = [
  ["", "Not set"],
  ["en", "English (en)"],
  ["de", "German (de)"],
  ["fr", "French (fr)"],
  ["es", "Spanish (es)"],
  ["ru", "Russian (ru)"],
  ["ja", "Japanese (ja)"],
  ["zh", "Chinese (zh)"],
];

/** What the style check does with a sentence too long: (value, label, note). */
export const MODES: [string, string, string][] = [
  ["warn", "Warn the agent", "The message goes through; the agent gets the exact sentence back."],
  [
    "ste-strict",
    "Refuse declared English (STE-strict)",
    "Refuses only when the message says it is English (its own language tag) or the project language below is English. A message in another language, or with no language known, only gets a warning.",
  ],
  ["off", "Off", ""],
];

/** `90d` as people say it: `90 days`, `1 year`, `Forever`, `12 hours`. */
export function lifetimeLabel(v: string): string {
  if (v === "forever") return "Forever";
  const m = /^(\d+)([dhm])$/.exec(v);
  if (m === null) return v;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === "d") {
    if (n === 365) return "1 year";
    return n === 1 ? "1 day" : `${n} days`;
  }
  if (unit === "h") return n === 1 ? "1 hour" : `${n} hours`;
  return `${n} minutes`;
}

/** The lifetimes to offer when the server has `current`. */
export function lifetimes(current: string): string[] {
  const out = [...LIFETIMES];
  if (current !== "" && !out.includes(current)) out.push(current);
  return out;
}

/** The languages to offer when the server has `current`. */
export function locales(current: string): [string, string][] {
  const out = LOCALES.map(([t, l]): [string, string] => [t, l]);
  if (!out.some(([t]) => t === current)) out.push([current, current]);
  return out;
}

/** "Messages and files": the values, as text (`max_words` as typed, checked before saving). */
export interface Messages {
  messages: string;
  files: string;
  mode: string;
  locale: string;
  max_words: string;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** From the server's retention and style answers. */
export function fromServer(retention: unknown, style: unknown): Messages {
  const words = at(style, "max_words");
  return {
    messages: str(at(retention, "messages")),
    files: str(at(retention, "attachments")),
    mode: str(at(style, "mode")),
    locale: str(at(style, "locale")),
    max_words: Number.isSafeInteger(words) ? String(words) : "",
  };
}

/** `s` as Rust's `i64` parse takes it: an optional sign and digits only. */
const int = (s: string) => (/^[+-]?\d+$/.test(s) ? Number(s) : undefined);

/** Why `m` can't be saved, if it can't. */
export function problem(m: Messages): string | undefined {
  const n = int(m.max_words.trim());
  return n !== undefined && n >= 5 && n <= 100
    ? undefined
    : "The longest sentence is 5 to 100 words.";
}

/** What to send to save `m` over `was`: the retention body and the style body, each only with the fields that changed. */
export function changes(m: Messages, was: Messages): [object | undefined, object | undefined] {
  const r: Record<string, unknown> = {};
  if (m.messages !== was.messages) r.messages = m.messages;
  if (m.files !== was.files) r.attachments = m.files;
  const s: Record<string, unknown> = {};
  if (m.mode !== was.mode) s.mode = m.mode;
  if (m.locale !== was.locale) s.locale = m.locale;
  const words = m.max_words.trim();
  const n = int(words);
  if (words !== was.max_words && n !== undefined) s.max_words = n;
  const some = (o: Record<string, unknown>) => (Object.keys(o).length > 0 ? o : undefined);
  return [some(r), some(s)];
}

/**
 * The server's values `now` with the person's unsaved edits `m` kept: a field
 * edited away from the old baseline `was` stays as edited; the others take
 * the server's value.
 */
export function rebase(m: Messages, was: Messages, now: Messages): Messages {
  const keys = ["messages", "files", "mode", "locale", "max_words"] as const;
  const out = { ...now };
  for (const k of keys) if (m[k] !== was[k]) out[k] = m[k];
  return out;
}

/** Each edit the server does not have (vs `stored`): (what, the server's value as said), so a draft is never taken for what is stored. */
export function unsaved(m: Messages, stored: Messages): [string, string][] {
  const mode = (v: string) => MODES.find(([x]) => x === v)?.[1] ?? v;
  const lang = (t: string) => locales(t).find(([v]) => v === t)?.[1] ?? t;
  const out: [string, string][] = [];
  if (m.messages !== stored.messages) out.push(["Messages", lifetimeLabel(stored.messages)]);
  if (m.files !== stored.files) out.push(["Files", lifetimeLabel(stored.files)]);
  if (m.mode !== stored.mode) out.push(["When a sentence is too long", mode(stored.mode)]);
  if (m.locale !== stored.locale) out.push(["Project language", lang(stored.locale)]);
  if (m.max_words.trim() !== stored.max_words)
    out.push(["Longest sentence", `${stored.max_words} words`]);
  return out;
}

/** What became of one part of a save: saved; refused, and why (nothing took effect); no answer or a server error (it may have taken effect). */
export type Outcome =
  | { kind: "saved" }
  | { kind: "refused"; why: string }
  | { kind: "unknown"; why: string };

function part(name: string, o: Outcome | undefined): string | undefined {
  if (o === undefined) return undefined;
  if (o.kind === "saved") return `${name} saved.`;
  if (o.kind === "refused") return `${name} not saved: ${o.why}`;
  return `${name}: no answer (${o.why}); it may be saved. The page says which changes the server confirms.`;
}

/** What a save of retention and style (each sent or not) did, said for people: which changes took effect, which did not, which may have. */
export function saveNote(retention?: Outcome, style?: Outcome): string {
  const said = [part("Retention", retention), part("Style", style)].filter(
    (x): x is string => x !== undefined,
  );
  if (said.length === 0) return "Nothing changed.";
  const sent = [retention, style].filter((o): o is Outcome => o !== undefined);
  return sent.every((o) => o.kind === "saved") ? "Saved." : said.join(" ");
}

/** Whether a person of `role` changes a project's settings. */
export const mayEdit = (role: string | undefined) => role === "owner" || role === "admin";

/** The roles an invite may give, offered to a person of `role` (never above their own). */
export function inviteRoles(role: string | undefined): string[] {
  if (role === "owner") return ["member", "admin", "owner"];
  return role === "admin" ? ["member", "admin"] : ["member"];
}
