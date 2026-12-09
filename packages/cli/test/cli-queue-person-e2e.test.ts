/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` in the modes "PR, merged by a person" and "Branch only" (no Rust
// counterpart): a fake GitHub API and its bare repository stand for GitHub, the
// project's working folder is a clone of that repository. The Queue pushes the
// commit to the Ticket's branch, opens the PR once, and watches it; the fake's
// `mergePull` is the person.

import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import {
  accepted,
  BRANCH,
  baseMoves,
  g,
  info,
  type Json,
  LOOK,
  mustFinish,
  queue,
  refs,
  tip,
  tipNow,
  until,
  untilPass,
  WAIT,
  waiting,
  writeTree,
} from "./queue-person-support.ts";
import { git } from "./runner-support.ts";

setDefaultTimeout(120_000);

test("PR merged by a person: the Ticket waits with the PR link, then a merge makes it Done and the branch goes", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h, "pr_person");
  const gh = await waiting(h, fake, head);
  // c1: the wait names the PR; nothing is merged by the Queue, the base is untouched.
  expect([gh.state, gh.pr_number, gh.landing]).toEqual(["waiting", 1, "pr_person"]);
  expect(String(gh.pr_url)).toBe("https://github.com/acme/widgets/pull/1");
  expect(fake.pulls[0]?.head).toBe(BRANCH);
  expect(g(h, fake.remote, "rev-parse", "main")).not.toBe(head);
  // A person merges (a commit of GitHub's own, not the PR's commit): the Ticket is Done.
  fake.mergePull(1, "squash");
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  const t = await info(h, "site#1");
  expect(t.state).toBe("done");
  expect((t.github as Json).state).toBe("merged");
  expect(refs(h, fake)).toEqual(["refs/heads/main"]);
  // c4: the clean folder's base moved to GitHub's new base head.
  const landed = g(h, fake.remote, "rev-parse", "main");
  expect(landed).not.toBe(head);
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(landed);
  expect(git(folder, ["status", "--porcelain=v1"])).toBe("");
  expect(new Set(fake.tokens)).toEqual(new Set(["machine-token"]));
  // c3: still the one PR.
  expect(fake.pulls).toHaveLength(1);
  fake.stop();
});

test("a merge while the Queue watches finishes the Ticket", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h, "pr_person");
  const first = queue(h, fake);
  await until("the PR", () => fake.pulls.length === 1 && tip(h, fake) === head);
  fake.mergePull(1, "merge");
  const [status, said] = await first;
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect((await info(h, "site#1")).state).toBe("done");
  expect(refs(h, fake)).toEqual(["refs/heads/main"]);
  const landed = g(h, fake.remote, "rev-parse", "main");
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(landed);
  expect(fake.pulls).toHaveLength(1);
  fake.stop();
});

test("a PR closed without merge returns the Ticket with that reason", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h, "pr_person");
  const base = g(h, fake.remote, "rev-parse", "main");
  const first = queue(h, fake);
  await until("the PR", () => fake.pulls.length === 1 && tip(h, fake) === head);
  fake.closePull(1);
  const [status, said] = await first;
  expect(status).toBe(EXIT_OK);
  expect(said).not.toContain("site#1: done");
  // c2: the Ticket returns (to a person, as a closed PR is a person's decision) with the reason; the base did not move.
  const t = await info(h, "site#1");
  expect(t.state).toBe("review");
  expect(String(t.note)).toContain("closed without merge");
  expect(String((t.github as Json).why)).toContain("closed without merge");
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(base);
  fake.stop();
});

test("a restart while a person has not merged yet resumes the same PR and opens no second one", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h, "pr_person");
  await waiting(h, fake, head);
  // The next Queue takes the same landing back and watches the same PR until a person merges it.
  const calls = fake.tokens.length;
  const second = queue(h, fake);
  await until("the second Queue to look at GitHub", () => fake.tokens.length > calls + 6);
  expect(fake.pulls).toHaveLength(1);
  fake.mergePull(1, "merge");
  const [status, said] = await second;
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect(fake.pulls).toHaveLength(1);
  expect((await info(h, "site#1")).state).toBe("done");
  fake.stop();
});

// A person merges at an exact point of a resumed pass: right after the pass's Nth look at the
// PRs of the branch (1: before it pushes, 2: after it pushed and before it asks for the PR).
// The merge is never repeated by a second PR: the pass finishes the Ticket.
for (const look of [1, 2]) {
  test(`a merge right after the pass's look ${look} at the PRs finishes the Ticket and opens no second PR`, async () => {
    const h = await Harness.start();
    const { fake, head } = await accepted(h, "pr_person");
    await waiting(h, fake, head);
    let looks = 0;
    fake.hooks.answered = (request) => {
      if (request.startsWith(LOOK) && ++looks === look) fake.mergePull(1, "merge");
    };
    await mustFinish(h, fake, await queue(h, fake), "the pass did not finish the Ticket");
    expect(fake.pulls).toHaveLength(1);
    expect((await info(h, "site#1")).state).toBe("done");
    expect(refs(h, fake)).toEqual(["refs/heads/main"]);
    fake.stop();
  });
}

// The same, in a pass that rebuilt the entry on a moved base, so that the head it pushes is not
// the head the PR was opened with. Look 1: the person merges the PR with the OLD head, before the
// push; the merged PR is the Ticket's landing, not a reason to open PR #2 for the new head.
// Look 2: the merge comes after the push, while the pass is about to watch.
for (const look of [1, 2]) {
  test.skipIf(!writeTree)(
    `a merge right after the look ${look} of a pass that rebuilt on a moved base finishes the Ticket and opens no second PR`,
    async () => {
      const h = await Harness.start();
      const { fake, head } = await accepted(h, "pr_person");
      await baseMoves(h, fake, head);
      let looks = 0;
      fake.hooks.answered = (request) => {
        if (request.startsWith(LOOK) && ++looks === look) fake.mergePull(1, "merge");
      };
      await mustFinish(h, fake, await queue(h, fake), "the rebuilding pass did not finish");
      // The merge met the old head at look 1 and the rebuilt head at look 2: the point is the one asked for.
      expect(fake.pulls[0]?.mergedSha === head).toBe(look === 1);
      expect(fake.pulls).toHaveLength(1);
      expect((await info(h, "site#1")).state).toBe("done");
      expect(refs(h, fake)).toEqual(["refs/heads/main"]);
      fake.stop();
    },
  );
}

// A PR of the Ticket's branch that was retargeted and merged into another branch has not landed
// the change on the configured base: it does not finish the Ticket, and a PR for the base is opened.
test("a PR merged into another branch than the base does not finish the Ticket", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h, "pr_person");
  await waiting(h, fake, head);
  g(h, fake.remote, "update-ref", "refs/heads/release", g(h, fake.remote, "rev-parse", "main"));
  const base = g(h, fake.remote, "rev-parse", "main");
  const first = fake.pulls[0];
  if (first === undefined) throw new Error("the first PR is missing");
  first.base = "release";
  fake.mergePull(1, "merge");
  const [status] = await queue(h, fake, WAIT);
  expect(status).not.toBe(EXIT_OK);
  expect(fake.pulls.map((p) => [p.number, p.base])).toEqual([
    [1, "release"],
    [2, "main"],
  ]);
  const t = await info(h, "site#1");
  expect(t.state).toBe("queue");
  expect((t.github as Json).state).toBe("waiting");
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(base);
  expect(refs(h, fake).sort()).toEqual([
    `refs/heads/${BRANCH}`,
    "refs/heads/main",
    "refs/heads/release",
  ]);
  fake.stop();
});

// The same while the pass already watches the PR: it is retargeted and merged into another branch
// right after the pass's first look at its state. The Ticket is not Done, the branch stays, a PR
// for the base is opened, and the Ticket shows that PR (the pass ends at its second wait).
test("a PR retargeted and merged into another branch during the watch opens a PR for the base and the Ticket shows it", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h, "pr_person");
  await waiting(h, fake, head);
  g(h, fake.remote, "update-ref", "refs/heads/release", g(h, fake.remote, "rev-parse", "main"));
  const base = g(h, fake.remote, "rev-parse", "main");
  let polls = 0;
  fake.hooks.answered = (request) => {
    if (!request.startsWith("GET /repos/acme/widgets/pulls/1") || ++polls !== 1) return;
    const p = fake.pulls[0];
    if (p === undefined) throw new Error("the first PR is missing");
    p.base = "release";
    fake.mergePull(1, "merge");
  };
  const [status, , err] = await queue(h, fake, { HMU_QUEUE_ENDS_AFTER_WAIT: "2" });
  expect(status).not.toBe(EXIT_OK);
  expect(err).toContain("ended while waiting");
  expect(fake.pulls.map((p) => [p.number, p.base])).toEqual([
    [1, "release"],
    [2, "main"],
  ]);
  const t = await info(h, "site#1");
  expect(t.state).toBe("queue");
  const gh = t.github as Json;
  expect([gh.state, gh.pr_number, gh.pr_url]).toEqual([
    "waiting",
    2,
    "https://github.com/acme/widgets/pull/2",
  ]);
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(base);
  expect(refs(h, fake)).toContain(`refs/heads/${BRANCH}`);
  fake.stop();
});

test("a folder with uncommitted changes is left as it is after a person's merge, and the Ticket says so", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h, "pr_person", true);
  const before = {
    main: git(folder, ["rev-parse", "refs/heads/main"]),
    status: git(folder, ["status", "--porcelain=v1"]),
    readme: readFileSync(join(folder, "README.md"), "utf8"),
    notes: readFileSync(join(folder, "notes.txt"), "utf8"),
  };
  await waiting(h, fake, head);
  fake.mergePull(1, "squash");
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  const t = await info(h, "site#1");
  expect(t.state).toBe("done");
  expect(g(h, fake.remote, "rev-parse", "main")).not.toBe(before.main);
  // c4: the folder is exactly as it was, and the Ticket carries the note.
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(before.main);
  expect(git(folder, ["status", "--porcelain=v1"])).toBe(before.status);
  expect(readFileSync(join(folder, "README.md"), "utf8")).toBe(before.readme);
  expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe(before.notes);
  expect(String((t.github as Json).folder_note)).toContain("uncommitted changes");
  fake.stop();
});

test.skipIf(!writeTree)(
  "a base that moves while the PR is open is rebuilt on and the same branch and PR carry it",
  async () => {
    const h = await Harness.start();
    const { fake, head } = await accepted(h, "pr_person");
    const moved = await baseMoves(h, fake, head);
    const started = fake.log.length;
    fake.log.push("-- test: second pass starts");
    const second = queue(h, fake);
    // The pass has pushed the rebuilt head and looked at the PR again (its look 2: the PR is
    // open): that is the state the merge below needs. A merge at an earlier point is the case
    // of the two tests above, at exact points; here the wait is for what the pass has done.
    await untilPass(
      h,
      fake,
      second,
      "the pass's look at the PRs after its push",
      () => fake.log.slice(started).filter((r) => r.startsWith(LOOK)).length >= 2,
    );
    const pushed = tipNow(h, fake);
    expect(pushed).not.toBe(head);
    expect(g(h, fake.remote, "merge-base", "--is-ancestor", moved, pushed)).toBe("");
    fake.mergePull(1, "merge");
    await mustFinish(h, fake, await second, "the second pass did not finish the Ticket");
    expect(fake.pulls).toHaveLength(1);
    expect((await info(h, "site#1")).state).toBe("done");
    expect(g(h, fake.remote, "ls-tree", "--name-only", "main")).toContain("lead.txt");
    fake.stop();
  },
);

test("Branch only pushes the commit to the Ticket's branch, opens no PR, keeps the branch and finishes the Ticket", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h, "branch");
  const base = g(h, fake.remote, "rev-parse", "main");
  const before = git(folder, ["rev-parse", "refs/heads/main"]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  // c5: the commit is on the branch, no PR, the base and the folder are where they were.
  expect(tip(h, fake)).toBe(head);
  expect(fake.pulls).toHaveLength(0);
  expect(refs(h, fake).sort()).toEqual([`refs/heads/${BRANCH}`, "refs/heads/main"]);
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(base);
  const t = await info(h, "site#1");
  expect(t.state).toBe("done");
  const gh = t.github as Json;
  expect([gh.state, gh.branch, gh.branch_url, gh.pr_number]).toEqual([
    "branch",
    BRANCH,
    `https://github.com/acme/widgets/tree/${BRANCH}`,
    null,
  ]);
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(before);
  expect(gh.folder_note ?? null).toBeNull();
  expect(git(folder, ["for-each-ref", "refs/heads/hmu/queue"])).toBe("");
  fake.stop();
});
