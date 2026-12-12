/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The published release of a train fires `group_release_published` once for
// the whole train, with the train's CHANGELOG section: two member groups make
// one Request at the linked project, and a repeated tag report makes nothing.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { releaseTagReport } from "@hitmeup/store/src/project/request-groups-release-tag.ts";
import { getProjectDb } from "../src/projects.ts";
import { count, get, passes, post } from "./ask-fed.ts";
import { accept, invite, listenFed } from "./fed-support.ts";
import { testServer } from "./support.ts";
import { call, ok, type Team, team } from "./team.ts";

const SHA = "c".repeat(40);
const LOG = "## 1.2.0\n- site, shop: one release";
const TAG = {
  tag: "v1.2.0",
  ok: true,
  run_url: "https://example.test/run/1",
  release_url: "https://example.test/r/v1.2.0",
};

const dbOf = (t: Team) => getProjectDb(t.srv.state.projects, t.pid);

/** Alpha's train T1 (groups g1 and g2) released with tag v1.2.0 in web, not published yet. */
async function train(alpha: Team): Promise<void> {
  for (const code of ["site", "shop"])
    await ok(post(alpha, alpha.alex, "/requests", { chat: "#ops", title: code, code }));
  write(dbOf(alpha), (c) => {
    c.run(
      `INSERT INTO release_trains(id,seq,state,reason,due_at,version,tag,release_repo,changelog,
              released_at,created_at,updated_at)
        VALUES ('T1',1,'done','asked',1,'1.2.0','v1.2.0','web','${LOG}',2,1,2)`,
    );
    for (const [n, code] of [
      [1, "site"],
      [2, "shop"],
    ] as const) {
      c.run(
        `INSERT INTO request_groups(id,seq,code,state,reason,decision_id,created_at,created_by,updated_at,
                release_tag,release_repo,merge_sha,for_train,train_id,released_at)
          SELECT 'G${n}',${n},'g${n}','done','x','D1',1,id,1,'v1.2.0','web','${SHA}',1,'T1',2
            FROM principals WHERE name='alex'`,
      );
      c.run(
        `INSERT INTO request_group_items(request_id,group_id,position,reason,added_at,added_by)
          SELECT id,'G${n}',0,'x',1,created_by FROM work_requests WHERE code='${code}'`,
      );
    }
  });
}

test("c3: a published train makes one Request at the linked project with the train's changelog", async () => {
  const srv = testServer();
  listenFed(srv);
  const alpha = await team(srv, "alpha");
  const beta = await team(srv, "beta");
  await ok(accept(beta, { code: await invite(alpha, alpha.alex) }));
  const rule = { id: "archive", event: "group_release_published", link: "beta" };
  await ok(
    call(srv, "PUT", "/v1/projects/alpha/settings/chain_rules", alpha.alex, {
      value: [{ ...rule, text: "Archive {tag} of {repo}: {release_url}\n{changelog}" }],
    }),
  );
  await train(alpha);
  expect(releaseTagReport(dbOf(alpha), "web", TAG)).toEqual({
    applied: true,
    code: "t1",
    state: "done",
  });
  expect(releaseTagReport(dbOf(alpha), "web", TAG).applied).toBe(false);
  await passes([alpha, beta], 6);
  expect(count(alpha, "SELECT count(*) AS n FROM work_asks")).toBe(1);
  const items = (await get(beta, beta.alex, "/requests?state=inbox")).items ?? [];
  expect(items.map((i) => String(i.text))).toEqual([
    `Archive v1.2.0 of web: https://example.test/r/v1.2.0\n${LOG}`,
  ]);
  srv.stop();
});
