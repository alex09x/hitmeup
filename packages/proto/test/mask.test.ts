/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { forgetSecret, MASK, mask, maskRegistered, registerSecret } from "../src/index.ts";

test("masks literal values in every position until they are forgotten", () => {
  const value = "example.+[value]";
  const input = `${value}left${value}right${value}`;
  expect(registerSecret(value)).toBe(true);
  try {
    expect(mask(input)).toBe(`${MASK}left${MASK}right${MASK}`);
  } finally {
    forgetSecret(value);
  }
  expect(mask(input)).toBe(input);
});

test("accepts short values and refuses the empty string", () => {
  expect(registerSecret("")).toBe(false);
  expect(registerSecret("Q7!")).toBe(true);
  try {
    expect(mask("Q7! xQ7! Q7!")).toBe("*** x*** ***");
  } finally {
    forgetSecret("Q7!");
  }
  expect(mask("Authorization: Bearer example")).toBe("Authorization: Bearer ***");
});

test("redacts overlaps and keeps the unmasked layout", () => {
  registerSecret("a\nb");
  registerSecret("b.c");
  try {
    expect(maskRegistered("  a\nb.c\nnext\n")).toBe("  ***\nnext\n");
  } finally {
    forgetSecret("a\nb");
    forgetSecret("b.c");
  }
});

test("the same secret stays registered while another caller still needs it", () => {
  const value = "repeat-value";
  registerSecret(value);
  registerSecret(value);
  try {
    forgetSecret(value);
    expect(mask(value)).toBe(MASK);
  } finally {
    forgetSecret(value);
  }
  expect(mask(value)).toBe(value);
});
