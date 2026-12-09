/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Issue settings of a repository link, the intake of an issue as a Request,
// and Approve and Reject (no Rust counterpart).

import { expect, test } from "bun:test";
import { work as proto } from "@hitmeup/proto";
import { get, post, send } from "./board.ts";
import { ready } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, login, ok, team } from "./team.ts";

const LINK = "/repos/web/link";
const ISSUES = "/repos/web/issues";

const issue = (n: number, author: string, extra: Json = {}): Json => ({
  chat: "#ops",
  number: n,
  title: `Issue ${n}`,
  text: "It is broken.",
  url: `https://github.com/acme/shop/issues/${n}`,
  author,
  ...extra,
});

async function linked(settings: Json = { issues_intake: true }) {
  const t = await team();
  await ready(t);
  await ok(send(t, "PUT", t.alex, LINK, { github: "https://github.com/Acme/Shop", ...settings }));
  return t;
}

const repoWeb = async (t: Awaited<ReturnType<typeof team>>) =>
  ((await get(t, t.alex, "/repos")).items as Json[]).find((r) => r.name === "web") as Json;

test("intake, trusted authors and auto are set and read back", async () => {
  const t = await linked();
  expect(await repoWeb(t)).toMatchObject({
    issues_intake: true,
    trusted_authors: ["acme"],
    issues_auto: false,
  });
  const set = await ok(
    send(t, "PUT", t.alex, LINK, { trusted_authors: ["Alex09x", "bot"], issues_auto: true }),
  );
  expect(set).toMatchObject({ trusted_authors: ["alex09x", "bot"], issues_auto: true });
  expect(await repoWeb(t)).toMatchObject({
    issues_intake: true,
    trusted_authors: ["alex09x", "bot"],
    issues_auto: true,
  });
  await ok(send(t, "PUT", t.alex, LINK, { issues_intake: false, issues_auto: false }));
  expect(await repoWeb(t)).toMatchObject({ trusted_authors: ["alex09x", "bot"] });
  await expectError(
    await send(t, "PUT", t.alex, LINK, { trusted_authors: ["a b"] }),
    400,
    "request.invalid",
  );
  await expectError(
    await send(t, "PUT", t.bob, LINK, { issues_intake: true }),
    403,
    "scope.forbidden",
  );
});

test("an issue is one Request however often it is handed in; non-members are refused", async () => {
  const t = await linked();
  const first = await ok(send(t, "POST", t.alex, ISSUES, issue(7, "Acme")));
  expect(first).toMatchObject({
    state: "inbox",
    issue_number: 7,
    issue_author: "Acme",
    issue_url: "https://github.com/acme/shop/issues/7",
    approval: "none",
    title: "Issue 7",
  });
  const again = await send(t, "POST", t.alex, ISSUES, issue(7, "Acme"));
  expect(again.status).toBe(200);
  expect((await ok(Promise.resolve(again))).id).toBe(first.id);
  const items = (await get(t, t.alex, "/requests")).items as Json[];
  expect(items.filter((r) => r.issue_number === 7).length).toBe(1);
  // Not a member; a plain member.
  const [outsider] = login(t.srv, "erin");
  await expectError(
    await call(t.srv, "POST", `/v1/projects/shop${ISSUES}`, outsider, issue(8, "acme")),
    404,
    "address.not_found",
  );
  await expectError(await send(t, "POST", t.bob, ISSUES, issue(8, "acme")), 403, "scope.forbidden");
});

test("a Request from issue #N has the code ghN; a colliding code stays unique and valid", async () => {
  const t = await linked();
  const a = await ok(send(t, "POST", t.alex, ISSUES, issue(2119, "acme")));
  expect(a.code).toBe("gh2119");
  // Handed in again: the same Request, not a second code.
  expect((await ok(send(t, "POST", t.alex, ISSUES, issue(2119, "acme")))).code).toBe("gh2119");
  // A long number is cut at 8 characters by codeFrom, so these two meet at gh123456.
  const b = await ok(send(t, "POST", t.alex, ISSUES, issue(1234567, "acme")));
  const c = await ok(send(t, "POST", t.alex, ISSUES, issue(12345678, "acme")));
  expect(b.code).toBe("gh123456");
  expect(c.code).not.toBe(b.code);
  for (const code of [a.code, b.code, c.code]) expect(proto.validCode(String(code))).toBe(true);
  const tickets = (await get(t, t.alex, `/requests/${a.code}`)).tickets as Json[] | undefined;
  for (const [i, k] of (tickets ?? []).entries()) expect(k.name).toBe(`gh2119#${i + 1}`);
});

test("an issue needs intake on and a known binding", async () => {
  const t = await linked({ issues_intake: false });
  await expectError(
    await send(t, "POST", t.alex, ISSUES, issue(1, "acme")),
    422,
    "work.move_refused",
  );
  await expectError(
    await send(t, "POST", t.alex, "/repos/nope/issues", issue(1, "acme")),
    404,
    "address.not_found",
  );
});

test("an external author waits; the owner and an admin settle it, a member cannot", async () => {
  const t = await linked();
  await ok(send(t, "PATCH", t.alex, "/members/carol", { role: "admin" }));
  const a = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "mallory")));
  const b = await ok(send(t, "POST", t.alex, ISSUES, issue(2, "mallory")));
  expect(a.approval).toBe("pending");
  const path = (r: Json, verb: string) => `/requests/${r.code}/${verb}`;
  await expectError(
    await post(t, t.bob, path(a, "approve"), { if_rev: a.rev }),
    403,
    "scope.forbidden",
  );
  const ok1 = await ok(post(t, t.alex, path(a, "approve"), { if_rev: a.rev }));
  expect(ok1).toMatchObject({ approval: "approved", state: "inbox" });
  const ok2 = await ok(post(t, t.carol, path(b, "reject"), { note: "spam" }));
  expect(ok2).toMatchObject({ approval: "rejected", state: "cancelled" });
  // Only a pending Request.
  await expectError(await post(t, t.alex, path(a, "approve"), {}), 422, "work.move_refused");
  await expectError(await post(t, t.alex, path(b, "reject"), {}), 422, "work.move_refused");
});

test("a pending external Request is in 'For you' and leaves it once settled", async () => {
  const t = await linked();
  const a = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "mallory")));
  const listed = async (who: typeof t.alex) =>
    ((await get(t, who, "/waiting")).items as Json[]).filter((i) => i.name === a.code);
  const [item] = await listed(t.alex);
  expect(item).toMatchObject({
    kind: "request",
    external: true,
    issue_author: "mallory",
    issue_number: 1,
    issue_url: "https://github.com/acme/shop/issues/1",
    rev: a.rev,
    may_decide: true,
  });
  expect(String(item?.why)).toContain("External author");
  expect(JSON.stringify(item)).not.toContain("It is broken.");
  expect((await listed(t.bob))[0]).toMatchObject({ may_decide: false, do: [] });
  await ok(post(t, t.alex, `/requests/${a.code}/approve`, { if_rev: a.rev }));
  expect(await listed(t.alex)).toEqual([]);
});

test("a stale revision on approve or reject changes nothing", async () => {
  const t = await linked();
  const a = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "mallory")));
  for (const verb of ["approve", "reject"]) {
    await expectError(
      await post(t, t.alex, `/requests/${a.code}/${verb}`, { if_rev: Number(a.rev) + 5 }),
      409,
      "work.stale",
    );
  }
  expect((await get(t, t.alex, `/requests/${a.code}`)).approval).toBe("pending");
});
