/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an ACP agent said its session uses (crates/hmu/src/work_fmt/usage.rs):
// the tokens of its context and the cost. A Run whose agent said nothing
// shows nothing, not zeros.

import { at, type Json } from "./json.ts";
import { line } from "./msgfmt.ts";

/** `12345` → `12,345`. */
export function grouped(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Trailing zeros of a decimal off: `0.4500` → `0.45`, `2.000` → `2`. */
const trimmed = (s: string) => (s.includes(".") ? s.replace(/\.?0+$/, "") : s);

/**
 * An amount with four decimals, or four significant digits when it is
 * smaller (`0.00004`), so a cost that is not zero never reads as zero:
 * `0.45`, `2`, `0.1235`, `0.0000008`; below a trillionth, `1.5e-13`.
 */
export function amount(x: number): string {
  if (x === 0 || !Number.isFinite(x)) return "0";
  if (Math.abs(x) < 1e-12) {
    const [mantissa = "", exp = "0"] = x.toExponential(3).split("e");
    // Rust writes the exponent without a plus sign: `1.5e13`, `1.5e-13`.
    return `${trimmed(mantissa)}e${exp.replace(/^\+/, "")}`;
  }
  const places = Math.min(15, Math.max(4, 3 - Math.floor(Math.log10(Math.abs(x)))));
  return trimmed(x.toFixed(places));
}

const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** The line of a Run's usage, or nothing when the Run has none. */
export function usageLine(r: Json): string {
  const u = at(r, "usage");
  const used = at(u, "used");
  const size = at(u, "size");
  if (!count(used) || !count(size)) return "";
  const a = at(at(u, "cost"), "amount");
  const c = at(at(u, "cost"), "currency");
  const cost =
    typeof a === "number" && typeof c === "string" ? `, cost ${amount(a)} ${line(c, 8)}` : "";
  return `  context: ${grouped(used)} of ${grouped(size)} tokens${cost}\n`;
}
