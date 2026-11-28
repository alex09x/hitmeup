/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The style rule for agent messages (hitmeup-server tests/style.rs).

import { expect, test } from "bun:test";
import { agent, token } from "./agent.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const longEnglish = () =>
  `The deploy of the api is done and ${Array.from({ length: 30 }, (_, i) => `step${i}`).join(" ")} and it is fine.`;

const style = (t: Team, who: string, body: unknown) =>
  call(t.srv, "PUT", "/v1/projects/shop/style", who, body);

const builder = async (t: Team) => token(t.srv, await agent(t, t.alex, "builder", 1));

const firstWarning = (v: Json) => (v.warnings as Json[] | undefined)?.[0];

test("an agent gets warnings with exact spans", async () => {
  const t = await team();
  const tok = await builder(t);
  const body = `Short first. ${longEnglish()}`;
  const v = await t.sent(tok, { chat: "dm:@alex", body });
  const w = firstWarning(v) as Json;
  expect(w.code).toBe("style.sentence_too_long");
  const span = w.span as { start: number; end: number };
  expect(Buffer.from(body).subarray(span.start, span.end).toString()).toBe(longEnglish());
  expect(w.max_words).toBe(25);
  // Code and quotes are not checked; people are never checked.
  expect(
    (await t.sent(tok, { chat: "dm:@alex", body: `> ${longEnglish()}\nOk.` })).warnings,
  ).toBeUndefined();
  expect((await t.sent(t.alex, { chat: "dm:@bob", body: longEnglish() })).warnings).toBeUndefined();
});

test("strict refuses declared English only, and people never", async () => {
  const t = await team();
  const tok = await builder(t);
  // Only project admins set it; values are checked.
  await expectError(await style(t, t.bob, { mode: "ste-strict" }), 403, "scope.forbidden");
  await expectError(await style(t, t.alex, { mode: "loud" }), 400, "request.invalid");
  await expectError(await style(t, t.alex, { max_words: 2 }), 400, "request.invalid");
  await expectError(await style(t, t.alex, { locale: "en gb" }), 400, "request.invalid");
  expect(await ok(style(t, t.alex, { mode: "ste-strict", max_words: 20 }))).toEqual({
    mode: "ste-strict",
    max_words: 20,
    locale: null,
  });
  // No language declared anywhere: a guess never refuses, even for English-looking or ASCII Spanish text.
  const es =
    "La tarea va a pasar a otra fase a partir de ahora a menos que todo el equipo decida que no puede seguir en este momento.";
  for (const body of [longEnglish(), es]) {
    expect(firstWarning(await t.sent(tok, { chat: "dm:@alex", body }))?.code).toBe(
      "style.sentence_too_long",
    );
  }
  // Declared English (by the message, or by the project): refused.
  await expectError(
    await t.send(tok, { chat: "dm:@alex", body: longEnglish(), lang: "en" }),
    422,
    "style.sentence_too_long",
  );
  await ok(style(t, t.alex, { locale: "en" }));
  await expectError(
    await t.send(tok, { chat: "dm:@alex", body: longEnglish() }),
    422,
    "style.sentence_too_long",
  );
  // A message declared in another language only gets a warning.
  expect(firstWarning(await t.sent(tok, { chat: "dm:@alex", body: es, lang: "es" }))?.code).toBe(
    "style.sentence_too_long",
  );
  // A person is never refused.
  await t.sent(t.alex, { chat: "dm:@bob", body: longEnglish() });
  // An edit by the agent follows the same rule.
  const m = await t.sent(tok, { chat: "dm:@alex", body: "Short." });
  const path = `/v1/projects/shop/messages/${String((m.message as Json).id)}`;
  await expectError(
    await call(t.srv, "PATCH", path, tok, { body: longEnglish() }),
    422,
    "style.sentence_too_long",
  );
  // Off: nothing.
  await ok(style(t, t.alex, { mode: "off" }));
  expect((await t.sent(tok, { chat: "dm:@alex", body: longEnglish() })).warnings).toBeUndefined();
});

test("a keyed edit replays across a style change", async () => {
  const t = await team();
  const tok = await builder(t);
  await ok(style(t, t.alex, { locale: "en" }));
  const m = await t.sent(tok, { chat: "dm:@alex", body: "Short." });
  const path = `/v1/projects/shop/messages/${String((m.message as Json).id)}`;
  const edit = () =>
    t.srv.send(path, {
      method: "PATCH",
      headers: {
        "Hmu-Version": "1",
        "Idempotency-Key": "edit-k",
        authorization: `Bearer ${tok}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ body: longEnglish() }),
    });
  // Accepted in warn mode...
  expect((await edit()).status).toBe(200);
  // ...then strict: the same keyed edit replays its reply, no 422.
  await ok(style(t, t.alex, { mode: "ste-strict" }));
  const r = await edit();
  expect(r.status).toBe(200);
  expect(((await r.json()) as Json).body).toBe(longEnglish());
});

test("an indented code block is never refused", async () => {
  const t = await team();
  const tok = await builder(t);
  await ok(style(t, t.alex, { mode: "ste-strict" }));
  // A four-space-indented 26-word line, declared English.
  const code = `Run this:\n\n    ${Array.from({ length: 26 }, (_, i) => `arg${i}`).join(" ")}\n`;
  expect(
    (await t.sent(tok, { chat: "dm:@alex", body: code, lang: "en" })).warnings,
  ).toBeUndefined();
});
