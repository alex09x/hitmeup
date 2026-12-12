/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project for the release train tests: repositories (with or without a
// GitHub link), the setting `release_after_group_merge` on, a clock the test
// moves, and merged groups that end as the merge ends them (`finishTx`).

import type { groups } from "@hitmeup/proto";
import { read, write } from "../src/conn.ts";
import { finishTx } from "../src/project/request-groups-release.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { setProjectSetting } from "../src/project/settings.ts";
import { newBoard } from "./board-support.ts";

export const HOUR = 3_600_000;
/** The tests' start time. */
export const T0 = 1_000 * HOUR;
export const RUN = "https://github.com/acme/web/actions/runs/7";
export const REL = "https://github.com/acme/web/releases/tag/v1.4.0";

/** A repository of the project and its GitHub link. */
export interface Repo {
  name: string;
  github?: string;
}

/** A project with `repos` and the release setting on; groups are merged with `merge`. */
export function trainBoard(repos: Repo[] = [{ name: "web" }], on = true) {
  const b = newBoard();
  const clock = { t: T0 };
  b.db.clock = () => clock.t;
  write(b.db, (c) => {
    c.run(
      "INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('OWN', 'owner', 'human', 'acc', 'owner', 1)",
    );
    for (const r of repos)
      c.query(
        "INSERT INTO work_repos(name, url, base, set_by, set_at, github) VALUES (?1, 'u', 'main', 'A', 1, ?2)",
      ).run(r.name, r.github ?? null);
  });
  if (on) setProjectSetting(b.db, "release_after_group_merge", true, "OWN");
  let issue = 0;
  /** The code of the group of Request `code`. */
  const groupOf = (code: string) =>
    read(b.db, (c) =>
      c
        .query<{ code: string }, [string]>(
          `SELECT g.code AS code FROM request_groups g JOIN request_group_items i ON i.group_id=g.id
             JOIN work_requests r ON r.id=i.request_id WHERE r.code=?1`,
        )
        .get(code),
    )?.code as string;
  /**
   * A group of new Requests `codes` (each with an issue) merged now; `repo` is
   * where its Tickets landed (a Queue entry on its branch), none: not told. It
   * ends as the merge ends it. Its code.
   */
  const merge = (codes: string[], o: { repo?: string; urgent?: boolean } = {}): string => {
    for (const code of codes) b.ticket(`T-${code}`, b.building(`R-${code}`, code).id);
    write(b.db, (c) => {
      const [g] = createGroupsTx(c, null, [{ requests: codes, reason: "Together." }], "A", clock.t);
      if (g === undefined) throw new Error("no group");
      for (const code of codes) {
        issue += 1;
        c.query("UPDATE work_requests SET issue_number=?2, state='done' WHERE code=?1").run(
          code,
          issue,
        );
      }
      const branch = `hmu/group/${g.code}`;
      c.query(
        `UPDATE request_groups SET state='merging', branch=?2, branch_made_at=?3, merged_at=?3,
                merge_sha=?4, pr_url=?5, urgent=?6 WHERE id=?1`,
      ).run(
        g.id,
        branch,
        clock.t,
        g.code.padEnd(40, "0"),
        `https://github.com/acme/web/pull/${g.code.slice(1)}`,
        o.urgent === true ? 1 : 0,
      );
      if (o.repo !== undefined) {
        // A landed Queue entry on the branch, without its Run (no foreign keys for it).
        c.run("PRAGMA foreign_keys=OFF");
        c.query(
          `INSERT INTO work_queue(ticket_id,accepted_rev,candidate_id,repo,url,branch,phase,group_branch)
           VALUES (?1,1,?1,?2,'u','main','done',?3)`,
        ).run(`Q-${g.code}`, o.repo, branch);
        c.run("PRAGMA foreign_keys=ON");
      }
      finishTx(c, g.id, clock.t);
    });
    return groupOf(codes[0] as string);
  };
  /** Group `code`'s train columns and state. */
  const row = (code: string) =>
    read(b.db, (c) =>
      c
        .query<
          {
            state: string;
            for_train: number;
            train_id: string | null;
            release_tag: string | null;
            release_repo: string | null;
            released_at: number | null;
            release_url: string | null;
            release_published_at: number | null;
            rev: number;
          },
          [string]
        >(
          `SELECT state, for_train, train_id, release_tag, release_repo, released_at, release_url,
                  release_published_at, rev FROM request_groups WHERE code=?1`,
        )
        .get(code),
    );
  /** How many trains exist. */
  const trains = () =>
    read(b.db, (c) => c.query<{ n: number }, []>("SELECT count(*) AS n FROM release_trains").get())
      ?.n ?? 0;
  /**
   * Put group `code` on the old per-group path (`for_train` 0): `releasing`,
   * waiting for a person after a failed release, or `done` (with a tag when given).
   */
  const legacy = (
    code: string,
    state: "releasing" | "waiting_for_person" | "done",
    o: { tag?: string; repo?: string | null } = {},
  ) =>
    write(b.db, (c) =>
      c
        .query(
          `UPDATE request_groups SET for_train=0, state=?2, release_failed_at=?3, release_tag=?4,
                  release_repo=?5, released_at=?6 WHERE code=?1`,
        )
        .run(
          code,
          state,
          state === "waiting_for_person" ? clock.t : null,
          o.tag ?? null,
          o.repo ?? null,
          state === "done" && o.tag !== undefined ? clock.t : null,
        ),
    );
  return { ...b, clock, merge, row, trains, legacy };
}

/** A success report of `attempt` with the version, tag and changelog given. */
export const success = (
  attempt: number,
  o: { version?: string; tag?: string; changelog?: string; steps?: string[] } = {},
): groups.ReleaseReport => ({
  attempt,
  ok: true,
  steps: (o.steps ?? ["version", "changelog", "tag"]).map((name) => ({ name, detail: "" })),
  version: o.version ?? "1.4.0",
  tag: o.tag ?? "v1.4.0",
  changelog: o.changelog ?? "## 1.4.0\n- r1 r2 r3 site api",
});

/** A failure report of `attempt`. */
export const failure = (attempt: number, steps: string[] = []): groups.ReleaseReport => ({
  attempt,
  ok: false,
  steps: steps.map((name) => ({ name, detail: "" })),
  why: "The tag push was refused.",
});
