/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// JSON whose objects have unique keys (crates/hmu/src/runner_shape_json.rs):
// a planner's result with a key twice is refused before a value is lost,
// and a rejected key is never echoed. Keys compare after their escapes are
// read (`"a"` and `"a"` are the same key).

/** A parse error at a line and column; its message never holds the input. */
export class StrictJsonError extends Error {
  constructor(
    readonly line: number,
    readonly column: number,
    readonly kind: "Syntax" | "Eof" | "Data",
    detail: string,
  ) {
    super(`${detail} at line ${line} column ${column}`);
  }
}

export function parseStrict(raw: string): unknown {
  let i = 0;
  const where = (kind: "Syntax" | "Eof" | "Data", detail: string) => {
    const before = raw.slice(0, i);
    const line = before.split("\n").length;
    const column = i - before.lastIndexOf("\n");
    return new StrictJsonError(line, column, kind, detail);
  };
  const ws = () => {
    while (i < raw.length && " \t\n\r".includes(raw[i] as string)) i++;
  };
  const expect = (c: string) => {
    if (i >= raw.length) throw where("Eof", "EOF while parsing");
    if (raw[i] !== c) throw where("Syntax", `expected \`${c}\``);
    i++;
  };
  const string = (): string => {
    expect('"');
    let out = "";
    for (;;) {
      if (i >= raw.length) throw where("Eof", "EOF while parsing a string");
      const c = raw[i++] as string;
      if (c === '"') return out;
      if (c === "\\") {
        if (i >= raw.length) throw where("Eof", "EOF while parsing a string");
        const e = raw[i++] as string;
        const simple: Record<string, string> = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        };
        if (e in simple) out += simple[e];
        else if (e === "u") {
          const hex = raw.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex))
            throw where(hex.length < 4 ? "Eof" : "Syntax", "invalid escape");
          i += 4;
          out += String.fromCharCode(Number.parseInt(hex, 16));
        } else throw where("Syntax", "invalid escape");
      } else if (c < " ") {
        throw where("Syntax", "control character in a string");
      } else out += c;
    }
  };
  const value = (): unknown => {
    ws();
    if (i >= raw.length) throw where("Eof", "EOF while parsing a value");
    const c = raw[i];
    if (c === "{") {
      i++;
      const obj: Record<string, unknown> = Object.create(null);
      const seen = new Set<string>();
      ws();
      if (raw[i] === "}") {
        i++;
        return { ...obj };
      }
      for (;;) {
        ws();
        const key = string();
        // Never echo rejected keys into the public refusal.
        if (seen.has(key)) throw where("Data", "duplicate object key");
        seen.add(key);
        ws();
        expect(":");
        obj[key] = value();
        ws();
        if (raw[i] === ",") {
          i++;
          continue;
        }
        expect("}");
        return Object.fromEntries(Object.entries(obj));
      }
    }
    if (c === "[") {
      i++;
      const rows: unknown[] = [];
      ws();
      if (raw[i] === "]") {
        i++;
        return rows;
      }
      for (;;) {
        rows.push(value());
        ws();
        if (raw[i] === ",") {
          i++;
          continue;
        }
        expect("]");
        return rows;
      }
    }
    if (c === '"') return string();
    for (const [word, v] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (raw.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    const m = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(raw.slice(i));
    if (m === null) throw where("Syntax", "expected value");
    i += m[0].length;
    const n = Number(m[0]);
    if (!Number.isFinite(n)) throw where("Syntax", "invalid number");
    return n;
  };
  const v = value();
  ws();
  if (i < raw.length) throw where("Syntax", "trailing characters");
  return v;
}
