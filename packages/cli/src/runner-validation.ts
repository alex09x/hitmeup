/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Why an agent's JSON was refused (crates/hmu/src/runner_validation.rs): a
// public line that names only schema fields and positions (never the input's
// own keys), and a private one with the parser's detail.

export class ValidationFailure extends Error {
  constructor(
    readonly publicText: string,
    readonly privateText = publicText,
  ) {
    super(publicText);
  }
}

/** A JSON parse error of `context`, said by its position. */
export function jsonError(context: string, text: string, e: Error): ValidationFailure {
  const m = /position (\d+)/.exec(e.message);
  let line = 1;
  let column = 1;
  if (m !== null) {
    const at = Number(m[1]);
    const before = text.slice(0, at);
    line = before.split("\n").length;
    column = at - before.lastIndexOf("\n");
  }
  const kind = text.trim() === "" || /end of|unexpected end/i.test(e.message) ? "Eof" : "Syntax";
  return new ValidationFailure(
    `Invalid ${context} JSON at line ${line}, column ${column}: ${kind} fault.`,
    e.message,
  );
}

type Kind =
  | "str"
  | "number"
  | { nullable: Kind }
  | { array: Kind }
  | { object: Field[] }
  | { choice: string[] };
type Field = [string, Kind, boolean];

const RANGE: Kind = {
  object: [
    ["start", "number", true],
    ["end", "number", true],
  ],
};
const REPLACEMENT: Kind = {
  object: [
    ["target", "str", true],
    ["quote", "str", true],
    ["occurrence", { nullable: "number" }, false],
    ["range", { nullable: RANGE }, false],
  ],
};
const ANSWER: Kind = {
  object: [
    ["id", "str", true],
    ["disposition", { choice: ["done", "not_done"] }, true],
    ["reason", "str", true],
    ["replacement", { nullable: REPLACEMENT }, false],
  ],
};
const TICKET: Kind = {
  object: [
    ["title", "str", true],
    ["text", "str", false],
    ["criteria", { array: "str" }, true],
    ["profile", "str", true],
    ["blocked_by", { array: "number" }, false],
    ["waits_for", { array: "str" }, false],
  ],
};
const QUESTION: Kind = {
  object: [
    ["text", "str", true],
    ["options", { array: "str" }, true],
    ["recommended", "number", true],
  ],
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** The first place `value` breaks schema `kind`, said by schema names and positions only. */
function fault(value: unknown, kind: Kind, path: string): string | undefined {
  const wrong = (expected: string) => `${path} must be ${expected}.`;
  if (kind === "str") return typeof value === "string" ? undefined : wrong("a string");
  if (kind === "number") {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? undefined
      : wrong("a nonnegative integer");
  }
  if ("nullable" in kind) return value === null ? undefined : fault(value, kind.nullable, path);
  if ("choice" in kind)
    return typeof value === "string" && kind.choice.includes(value)
      ? undefined
      : wrong("a supported choice");
  if ("array" in kind) {
    if (!Array.isArray(value)) return wrong("an array");
    for (let i = 0; i < value.length; i++) {
      const why = fault(value[i], kind.array, `${path}[${i + 1}]`);
      if (why !== undefined) return why;
    }
    return undefined;
  }
  if (!isObject(value)) return wrong("an object");
  for (const [name, k, required] of kind.object) {
    const field = `${path}.${name}`;
    if (!Object.hasOwn(value, name)) {
      if (required) return `${field} is missing.`;
      continue;
    }
    const why = fault(value[name], k, field);
    if (why !== undefined) return why;
  }
  return Object.keys(value).some((k) => !kind.object.some(([n]) => n === k))
    ? `${path} contains an unknown field.`
    : undefined;
}

/** Why a Coordinator result does not have the shape of its `kind`. */
export function shapeError(value: unknown, privateText: string): ValidationFailure {
  const kind = isObject(value) ? value.kind : undefined;
  // An unknown kind: only `kind` is checked, which names the two it may be.
  let schema: Kind = { object: [["kind", { choice: ["draft", "questions", "answer"] }, true]] };
  if (kind === "draft") {
    schema = {
      object: [
        ["kind", { choice: ["draft"] }, true],
        ["spec", "str", true],
        ["assumptions", { array: "str" }, false],
        ["tickets", { array: TICKET }, true],
      ],
    };
  } else if (kind === "answer") {
    schema = {
      object: [
        ["kind", { choice: ["answer"] }, true],
        ["text", "str", true],
      ],
    };
  } else if (kind === "questions") {
    schema = {
      object: [
        ["kind", { choice: ["questions"] }, true],
        ["questions", { array: QUESTION }, true],
      ],
    };
  }
  return new ValidationFailure(
    fault(value, schema, "Coordinator result") ?? "Invalid Coordinator result: field type fault.",
    privateText,
  );
}

/** Why one comment answer does not have the answer's shape. */
export function answerError(value: unknown, label: string, privateText: string): ValidationFailure {
  return new ValidationFailure(
    fault(value, ANSWER, label) ?? `${label}: field type fault.`,
    privateText,
  );
}
