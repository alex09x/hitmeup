/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A refusal of Jev says why in the Run's route: its own short reason, never the key.

import { describe, expect, test } from "bun:test";
import { JevError, judge, refusal } from "../src/route-jev.ts";

const KEY = "ts-key-0123456789";
const NO_CREDITS =
  "Your organization has no available TypeSafe API credits. Please add more credits and/or set up auto-reload at https://console.typesafe.ai/settings/billing";

/** Ask a stand-in Jev that answers `status` with `body`; gives the reason of the failure. */
async function refused(status: number, body: string): Promise<JevError> {
  const jev = Bun.serve({ port: 0, fetch: () => new Response(body, { status }) });
  try {
    const j = {
      endpoint: `http://127.0.0.1:${jev.port}/v1`,
      key_field: "/jev/typesafeApiKey",
      model: "jev-latest",
      timeout_ms: 2000,
    };
    const v = (k: string) => (k === "TYPESAFE_API_KEY" ? KEY : undefined);
    return await judge(j, {}, ["a"], 2, v).then(
      () => {
        throw new Error("Jev was not refused");
      },
      (e) => e as JevError,
    );
  } finally {
    await jev.stop(true);
  }
}

describe("a refusal of Jev", () => {
  test("no credits: the reason names it, in whole sentences", async () => {
    const body = JSON.stringify({ detail: { error_type: "billing_error", message: NO_CREDITS } });
    const e = await refused(402, body);
    expect(e).toBeInstanceOf(JevError);
    expect(e.why).toBe(
      "it answered HTTP 402: Your organization has no available TypeSafe API credits.",
    );
    expect(e.sent).toBe(true);
  });

  test("a body that is no JSON error adds nothing", async () => {
    expect((await refused(500, "<html>Bad gateway</html>")).why).toBe("it answered HTTP 500");
    expect((await refused(403, "")).why).toBe("it answered HTTP 403");
    expect((await refused(400, JSON.stringify({ detail: { code: 7 } }))).why).toBe(
      "it answered HTTP 400",
    );
  });

  test("the other shapes of an error body are read", () => {
    expect(refusal(JSON.stringify({ error: { message: "Invalid API key" } }), KEY)).toBe(
      "Invalid API key",
    );
    expect(refusal(JSON.stringify({ message: "Not  found\nhere" }), KEY)).toBe("Not found here");
    expect(refusal(JSON.stringify({ detail: "Forbidden" }), KEY)).toBe("Forbidden");
  });

  test("the key never reaches the reason, and a long reason is cut", () => {
    expect(refusal(JSON.stringify({ message: `The key ${KEY} is not valid` }), KEY)).toBe(
      "The key *** is not valid",
    );
    const long = refusal(JSON.stringify({ message: "x".repeat(500) }), KEY);
    expect(long).toBe("x".repeat(120));
  });
});
