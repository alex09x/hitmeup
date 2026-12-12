/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Whether the failure of a Run of an agent by API key is the API's word about
// an exhausted credit or a refused key (pure: text in, a plain reason out).
// The reasons are fixed texts: they never hold the key or any part of the reply.

/** What the API said: the credit is exhausted, or the key was refused. */
export type CreditKind = "credit" | "key";

export interface CreditFailure {
  kind: CreditKind;
  /** A plain reason for the board; holds no key. */
  reason: string;
}

const CREDIT = [
  /credit balance is too low/i,
  /insufficient_quota/i,
  /exceeded your current quota/i,
];
const KEY = [/invalid x-api-key/i, /authentication_error/i, /incorrect api key provided/i];

export const CREDIT_REASON = "credit exhausted: the API said the credit is used up";
export const KEY_REASON = "the key was refused: the API did not accept the API key";

/** The kind of failure `texts` (an ACP error, a result line, stderr) tell, if one of the two. */
export function creditFailure(...texts: (string | undefined)[]): CreditFailure | undefined {
  const all = texts.filter((t): t is string => t !== undefined && t !== "").join("\n");
  if (CREDIT.some((p) => p.test(all))) return { kind: "credit", reason: CREDIT_REASON };
  if (KEY.some((p) => p.test(all))) return { kind: "key", reason: KEY_REASON };
  return undefined;
}
