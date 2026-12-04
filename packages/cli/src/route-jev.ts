/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Ask Jev (TypeSafe System One) which of the described models fits one piece
// of work, and how much effort it needs: one call, two questions
// (crates/hmu/src/route_jev.rs).

import { readFileSync } from "node:fs";
import { expand, type Jev } from "./route-config.ts";

const MODEL_ASK =
  "Pick the cheapest model that can do the coding work in `prompt` well. Prefer a smaller model unless the work clearly needs more capability.";
const EFFORT_ASK = "How much careful reasoning does the work in `prompt` need?";
/** The most of the work text sent (characters). */
const PROMPT_MAX = 16_000;
/** The most of an answer read (bytes). */
const ANSWER_MAX = 256 * 1024;
const TRIES = 3;

/** Jev's answer: the models from most to least likely, and an effort. */
export interface Judged {
  /** [name, probability], the most probable first: that one runs. */
  models: [string, number][];
  /** The probability of the model that runs. */
  confidence: number;
  /** The model Jev named and its confidence, when another was more probable. */
  named?: [string, number];
  /** An index into the efforts, low first. */
  effort: number;
}

/** A failure to ask: a short reason with no secret, and whether the work text may have left the machine. */
export class JevError extends Error {
  constructor(
    readonly why: string,
    readonly sent: boolean,
  ) {
    super(why);
  }
}

/** The JSON pointer `ptr` in `v`. */
function pointer(v: unknown, ptr: string): unknown {
  return ptr
    .split("/")
    .slice(1)
    .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>(
      (o, k) =>
        o !== null && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined,
      v,
    );
}

/** The TypeSafe key: $TYPESAFE_API_KEY, else the field the routing file names in the file it names. */
function key(j: Jev, v: (k: string) => string | undefined): string {
  const env = v("TYPESAFE_API_KEY")?.trim();
  if (env !== undefined && env !== "") return env;
  if (j.key_file === undefined) throw new Error("no TypeSafe key");
  const file = expand(j.key_file, v);
  if (file === undefined) throw new Error("no home folder");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error("the TypeSafe key file cannot be read");
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("the TypeSafe key file is not JSON");
  }
  const k = pointer(doc, j.key_field);
  if (typeof k !== "string" || k.trim() === "")
    throw new Error(`the TypeSafe key file has no key at ${j.key_field}`);
  return k.trim();
}

/** The call's body: each allowed model name with its description, and the effort descriptions, low first. */
export function jevBody(
  j: Jev,
  work: string,
  role: string,
  models: [string, string][],
  efforts: string[],
) {
  return {
    model: j.model,
    state: { prompt: [...work].slice(0, PROMPT_MAX).join(""), role },
    questions: {
      model: { type: "choice", instructions: MODEL_ASK, criteria: Object.fromEntries(models) },
      effort: { type: "score", instructions: EFFORT_ASK, criteria: efforts },
    },
  };
}

/** The most of a refusal's own words kept (characters). */
const SAID_MAX = 120;

/**
 * What a refusal says for itself (no credits, a bad key): the `message` of a
 * JSON error body, on one line, kept short, and without the key `k`. Anything
 * else (a page, an unknown shape) gives nothing.
 */
export function refusal(text: string, k: string): string {
  let doc: unknown;
  try {
    doc = JSON.parse(text.slice(0, ANSWER_MAX));
  } catch {
    return "";
  }
  const o = (v: unknown) =>
    v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const top = o(doc);
  const said = [o(top.detail).message, o(top.error).message, top.message, top.detail].find(
    (x) => typeof x === "string" && x.trim() !== "",
  );
  if (typeof said !== "string") return "";
  const line = said.replaceAll(k, "***").replace(/\s+/g, " ").trim();
  const cut = [...line].slice(0, SAID_MAX).join("");
  if (cut === line) return line;
  // Too long: the whole sentences that fit, else the cut text.
  const end = cut.lastIndexOf(". ");
  return end > 0 ? cut.slice(0, end + 1) : cut;
}

/** Ask Jev; throws a JevError. */
export async function judge(
  j: Jev,
  body: unknown,
  allowed: string[],
  efforts: number,
  v: (k: string) => string | undefined,
): Promise<Judged> {
  let k: string;
  try {
    k = key(j, v);
  } catch (e) {
    throw new JevError((e as Error).message, false);
  }
  const ask = async (): Promise<unknown> => {
    let last = "";
    for (let attempt = 0; attempt < TRIES; attempt++) {
      let r: Response;
      try {
        r = await fetch(j.endpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          redirect: "manual",
        });
      } catch {
        throw new Error("it could not be reached");
      }
      if (r.status === 429 || r.status === 529) {
        last = `it was overloaded (HTTP ${r.status})`;
        await Bun.sleep(200 * (attempt + 1));
        continue;
      }
      if (!r.ok) {
        const said = refusal(await r.text().catch(() => ""), k);
        throw new Error(`it answered HTTP ${r.status}${said === "" ? "" : `: ${said}`}`);
      }
      let bytes: ArrayBuffer;
      try {
        bytes = await r.arrayBuffer();
      } catch {
        throw new Error("its answer was cut off");
      }
      if (bytes.byteLength > ANSWER_MAX) throw new Error("its answer is too long");
      try {
        return JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new Error("its answer is not JSON");
      }
    }
    throw new Error(last);
  };
  let answer: unknown;
  try {
    answer = await Promise.race([
      ask(),
      Bun.sleep(j.timeout_ms).then(() => {
        throw new Error(`no answer in ${j.timeout_ms} ms`);
      }),
    ]);
  } catch (e) {
    throw new JevError((e as Error).message, true);
  }
  try {
    return readAnswers((answer as { answers?: unknown })?.answers, allowed, efforts);
  } catch (e) {
    throw new JevError((e as Error).message, true);
  }
}

const unit = (x: unknown) =>
  typeof x === "number" && Number.isFinite(x) ? Math.min(Math.max(x, 0), 1) : undefined;

/** The two answers; a score runs from 0 to the number of efforts minus one and is rounded. */
export function readAnswers(a: unknown, allowed: string[], efforts: number): Judged {
  const o = (v: unknown) =>
    v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const m = o(o(a).model);
  const choice = m.choice;
  if (typeof choice !== "string") throw new Error("its answer has no model choice");
  if (!allowed.includes(choice)) throw new Error("it chose a model that is not offered");
  const named0 = unit(m.confidence) ?? 0;
  const probs = o(m.probabilities);
  const models: [string, number][] = Object.entries(probs).flatMap(([k, v]) => {
    const p = unit(v);
    return allowed.includes(k) && k !== choice && p !== undefined
      ? [[k, p] as [string, number]]
      : [];
  });
  models.push([choice, unit(probs[choice]) ?? named0]);
  // The most probable runs; on a tie, the one Jev named.
  models.sort(
    (x, y) =>
      y[1] - x[1] ||
      Number(y[0] === choice) - Number(x[0] === choice) ||
      Number(x[0] > y[0]) - Number(x[0] < y[0]),
  );
  const top = models[0] as [string, number];
  const named: [string, number] | undefined = top[0] !== choice ? [choice, named0] : undefined;
  const confidence = named !== undefined ? top[1] : named0;
  for (const name of allowed) if (!models.some(([n]) => n === name)) models.push([name, 0]);
  const score = o(o(a).effort).score;
  if (typeof score !== "number" || !Number.isFinite(score))
    throw new Error("its answer has no effort score");
  const j: Judged = {
    models,
    confidence,
    effort: Math.min(Math.max(Math.round(score), 0), Math.max(efforts - 1, 0)),
  };
  if (named !== undefined) j.named = named;
  return j;
}
