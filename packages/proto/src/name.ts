/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Principal, group and project names (crates/hitmeup-proto/src/name.rs):
// 1-64 characters, `[a-z0-9][a-z0-9_-]*`, lowercased; a name shaped like an
// id is reserved, so a name can never redirect an id lookup.

import { z } from "zod";
import { ApiError } from "./error.ts";
import { isUlid } from "./ulid.ts";

const SHAPE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** `input` as a name, lowercased, or the `address.syntax` error. */
export function parseName(input: string): string {
  const s = input.toLowerCase();
  if (!SHAPE.test(s)) {
    throw ApiError.addressSyntax(
      `Invalid name ${JSON.stringify(input)}.`,
      "Names are 1-64 characters: start with a letter or digit, then letters, digits, '_' or '-'.",
    );
  }
  if (isUlid(s)) {
    throw ApiError.addressSyntax(
      `${JSON.stringify(input)} looks like an id and can't be a name.`,
      "Choose a name that isn't 26 letters and digits in a row.",
    );
  }
  return s;
}

/** A name on the wire: checked and lowercased. */
export const Name = z
  .string()
  .transform((s, ctx) => {
    try {
      return parseName(s);
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as ApiError).message });
      return z.NEVER;
    }
  })
  .brand("Name");
export type Name = z.infer<typeof Name>;
