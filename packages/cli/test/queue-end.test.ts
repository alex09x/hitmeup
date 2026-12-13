/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue's steps at the end of a group, and the review agent's lane, with
// the server, Git and GitHub replaced by recorders: the PR opens for the head
// the review passed on (never a second one), a green check is reported, a red
// one is reported with the paths it names, the merge happens once even when
// the Queue stopped before reporting it, the issues are closed after it, and
// a review verdict (pass, findings, an answer refused and asked again) reaches
// the server.

import { expect, test } from "bun:test";
import { type Client, ClientError } from "@hitmeup/client";
import { type EndGit, type EndGithub, type EndIo, endGroups, pathsIn } from "../src/queue-end.ts";
import { parseVerdict, reviewGroup, reviewPrompt } from "../src/worker-group-review.ts";

type Obj = Record<string, unknown>;
const H = "c".repeat(40);
const MERGE = "d".repeat(40);

interface Stand {
  jobs: Obj[];
  reports: Obj[];
  said: string[];
  github: EndGithub & {
    calls: string[];
    state: {
      ci: string;
      merged: boolean;
      open: boolean;
      required: string[];
      names: string[];
      base: string;
      notes: string;
      mergedHead: string;
    };
  };
  io: Pick<EndIo, "call" | "repo" | "say">;
  tools: () => Promise<Pick<EndIo, "git" | "github">>;
  failReport?: boolean;
}

function stand(job: Obj): Stand {
  const s: Stand = {
    jobs: [
      {
        code: "g1",
        branch: "hmu/group/g1",
        head: null,
        pr_number: null,
        landed: [],
        issues: [],
        landing: "direct",
        requests: [{ code: "site", title: "Site", issue_number: 41 }],
        ...job,
      },
    ],
    reports: [],
    said: [],
    github: undefined as never,
    io: undefined as never,
    tools: undefined as never,
  };
  const state = {
    ci: "green",
    merged: false,
    open: false,
    required: ["lint", "test"],
    names: ["lint", "test"],
    base: "main",
    notes: "FAIL src/page.ts:3 expected title",
    mergedHead: H,
  };
  const calls: string[] = [];
  s.github = {
    calls,
    state,
    findOpenPull: async () => {
      calls.push("find");
      return state.open ? { number: 5, url: "https://x/pull/5", headSha: H } : undefined;
    },
    openPull: async (a) => {
      calls.push(`open:${a.head}->${a.base}`);
      state.open = true;
      return { number: 5, url: "https://x/pull/5", headSha: H };
    },
    branchRules: async () => ({ requiredChecks: state.required }),
    checkNames: async () => state.names,
    checkState: async (_sha, required) => {
      calls.push(`state:${required.length}`);
      // A required check that has not reported keeps the answer pending.
      const missing = required.some((r) => !state.names.includes(r));
      return {
        state: (missing && state.ci === "green" ? "pending" : state.ci) as "green",
        failing: state.ci === "red" ? ["test"] : [],
      };
    },
    failureNotes: async () => state.notes,
    pullState: async () => ({
      state: state.merged ? "merged" : "open",
      base: state.base,
    }),
    mergePull: async (_n, _t, sha) => {
      calls.push(`merge:${sha}`);
      state.merged = true;
      return MERGE;
    },
    updateBranch: async () => ({ result: "accepted", detail: "" }),
    mergedHead: async () => state.mergedHead,
    mergedSha: async () => MERGE,
    closeIssue: async (n) => {
      calls.push(`close:${n}`);
    },
  };
  const git: EndGit = {
    heads: async () => ({ base: "e".repeat(40), head: H }),
    diff: async () => "diff --git a/src/page.ts b/src/page.ts\n",
    files: async (old) => (old === "o1" ? ["src/page.ts"] : ["README.md"]),
  };
  s.io = {
    repo: "web",
    say: (t) => s.said.push(t),
    call: async (path, body) => {
      if (path === "/groups") return { repo: { base: "main" }, jobs: s.jobs };
      if (s.failReport) throw new Error("the Queue stopped");
      s.reports.push((body as Obj).report as Obj);
      return { applied: true };
    },
  };
  s.tools = async () => ({ git, github: s.github });
  return s;
}

const run = (s: Stand) => endGroups(s.io, s.tools);

test("the whole diff is read from Git with the files each Ticket landed, and reported", async () => {
  const s = stand({
    action: "diff",
    landed: [
      { ticket: "site#1", old: "o1", head: "h1" },
      { ticket: "more#1", old: "o2", head: "h2" },
    ],
  });
  expect(await run(s)).toBe(1);
  expect(s.reports).toEqual([
    {
      kind: "diff",
      head: H,
      diff: "diff --git a/src/page.ts b/src/page.ts\n",
      tickets: [
        { ticket: "site#1", files: ["src/page.ts"] },
        { ticket: "more#1", files: ["README.md"] },
      ],
    },
  ]);
});

test("c1: the PR opens for the reviewed head only, once, and never a second one", async () => {
  const s = stand({ action: "pr", head: H });
  await run(s);
  await run(s);
  expect(s.github.calls.filter((c) => c.startsWith("open"))).toEqual(["open:hmu/group/g1->main"]);
  expect(s.reports.map((r) => [r.kind, r.head, r.number])).toEqual([
    ["pr", H, 5],
    ["pr", H, 5],
  ]);
  // The branch moved after the review: no PR for a head nobody reviewed.
  const moved = stand({ action: "pr", head: "f".repeat(40) });
  expect(await run(moved)).toBe(1);
  expect(moved.github.calls).toEqual([]);
  expect(moved.reports).toEqual([]);
  expect(moved.said.join("\n")).toContain("waits for a new review");
});

test("the checks of the reviewed head: pending waits, green and red are reported", async () => {
  const s = stand({ action: "ci", head: H, pr_number: 5 });
  s.github.state.ci = "pending";
  expect(await run(s)).toBe(0);
  expect(s.reports).toEqual([]);
  s.github.state.ci = "green";
  expect(await run(s)).toBe(1);
  expect(s.reports).toEqual([{ kind: "ci_green", head: H }]);
  // c3: a red check goes to the server with what it says and the paths it names.
  const red = stand({ action: "ci", head: H, pr_number: 5 });
  red.github.state.ci = "red";
  await run(red);
  const [r] = red.reports;
  expect(r).toMatchObject({ kind: "ci_red", head: H, files: ["src/page.ts"] });
  expect(String(r?.why)).toContain("failed on");
  expect(String(r?.why)).toContain("test");
  // The required checks and every reported check are both asked.
  expect(red.github.calls).toContain("state:0");
  expect(red.github.calls).toContain("state:2");
});

test("c2: one green check with the full test not yet reported is not green", async () => {
  const s = stand({ action: "ci", head: H, pr_number: 5 });
  s.github.state.names = ["lint"];
  expect(await run(s)).toBe(0);
  expect(s.reports).toEqual([]);
  s.github.state.names = ["lint", "test"];
  expect(await run(s)).toBe(1);
  expect(s.reports).toEqual([{ kind: "ci_green", head: H }]);
});

test("c2: with no required checks, the first report only records what the head has", async () => {
  const s = stand({ action: "ci", head: "a".repeat(40), pr_number: 5 });
  s.github.state.required = [];
  s.github.state.names = [];
  expect(await run(s)).toBe(0);
  s.github.state.names = ["lint", "test"];
  expect(await run(s)).toBe(0);
  expect(s.reports).toEqual([]);
  expect(await run(s)).toBe(1);
  expect(s.reports).toEqual([{ kind: "ci_green", head: "a".repeat(40) }]);
});

test("c2: a PR retargeted to another branch is not merged and closes no issue", async () => {
  const s = stand({ action: "merge", head: H, pr_number: 5, issues: [41] });
  s.github.state.base = "dev";
  expect(await run(s)).toBe(0);
  expect(s.github.calls.filter((c) => c.startsWith("merge"))).toEqual([]);
  expect(s.reports).toHaveLength(1);
  expect(s.reports[0]).toMatchObject({ kind: "stopped" });
  expect(String(s.reports[0]?.why)).toContain("targets dev, not the base main");
  // An already merged PR of another base is not accepted either.
  s.github.state.merged = true;
  s.reports.length = 0;
  expect(await run(s)).toBe(0);
  expect(s.reports.map((r) => r.kind)).toEqual(["stopped"]);
  expect(s.github.calls.filter((c) => c.startsWith("close"))).toEqual([]);
});

test("c2: the merge happens once, also when the Queue stopped before it reported it", async () => {
  const s = stand({ action: "merge", head: H, pr_number: 5 });
  s.github.state.open = true;
  s.failReport = true;
  expect(await run(s).catch((e) => String(e))).toContain("the Queue stopped");
  expect(s.github.calls.filter((c) => c === `merge:${H}`)).toHaveLength(1);
  // After the restart the PR is seen merged: its merge commit is read and reported, nothing is merged again.
  s.failReport = false;
  expect(await run(s)).toBe(1);
  expect(s.github.calls.filter((c) => c === `merge:${H}`)).toHaveLength(1);
  expect(s.reports).toEqual([{ kind: "merged", sha: MERGE }]);
});

test("c1: a diff that is too long is not cut: nothing is reported and the step waits", async () => {
  const s = stand({ action: "diff" });
  const git = await s.tools();
  git.git.diff = async () => "x".repeat(400 * 1024 + 1);
  s.tools = async () => git;
  expect(await run(s).catch((e) => String(e))).toContain("cannot be reviewed as a whole");
  expect(s.reports).toEqual([]);
});

test("c1: a failed read of the diff is an error, never a substitute", async () => {
  const s = stand({ action: "diff" });
  const git = await s.tools();
  git.git.diff = async () => {
    throw new Error("git diff failed");
  };
  s.tools = async () => git;
  expect(await run(s).catch((e) => String(e))).toContain("git diff failed");
  expect(s.reports).toEqual([]);
});

test("c2: a PR whose head is not the reviewed one is not merged", async () => {
  const s = stand({ action: "merge", head: H, pr_number: 5 });
  s.github.findOpenPull = async () => ({
    number: 5,
    url: "https://x/pull/5",
    headSha: "f".repeat(40),
  });
  expect(await run(s)).toBe(0);
  expect(s.github.calls.filter((c) => c.startsWith("merge"))).toEqual([]);
  expect(s.reports).toEqual([]);
});

test("c1/c2: an existing merge is accepted only when its head is the tested head", async () => {
  const ok = stand({ action: "merge", head: H, pr_number: 5, issues: [41] });
  ok.github.state.merged = true;
  expect(await run(ok)).toBe(1);
  expect(ok.reports).toEqual([{ kind: "merged", sha: MERGE }]);
  const other = "f".repeat(40);
  const bad = stand({ action: "merge", head: H, pr_number: 5, issues: [41] });
  bad.github.state.merged = true;
  bad.github.state.mergedHead = other;
  expect(await run(bad)).toBe(0);
  expect(bad.reports.map((r) => r.kind)).toEqual(["stopped"]);
  const why = String(bad.reports[0]?.why);
  expect(why).toContain(other.slice(0, 12));
  expect(why).toContain(H.slice(0, 12));
  expect(bad.github.calls.filter((c) => c.startsWith("close") || c.startsWith("merge"))).toEqual(
    [],
  );
});

test("c3: the Queue does not merge when the PR head moved, and says which heads differ", async () => {
  const s = stand({ action: "merge", head: H, pr_number: 5 });
  const other = "f".repeat(40);
  s.github.findOpenPull = async () => ({ number: 5, url: "https://x/pull/5", headSha: other });
  expect(await run(s)).toBe(0);
  expect(s.github.calls.filter((c) => c.startsWith("merge"))).toEqual([]);
  expect(s.said.join("\n")).toContain(other.slice(0, 12));
  expect(s.said.join("\n")).toContain(H.slice(0, 12));
});

test("a PR that a person merges is only read, never merged by the Queue", async () => {
  const s = stand({ action: "merge", head: H, pr_number: 5, landing: "pr_person" });
  expect(await run(s)).toBe(0);
  expect(s.github.calls).toEqual([]);
  s.github.state.merged = true;
  expect(await run(s)).toBe(1);
  expect(s.reports).toEqual([{ kind: "merged", sha: MERGE }]);
});

test("each issue of the group is closed after the merge and reported", async () => {
  const s = stand({ action: "close_issues", issues: [41, 42] });
  expect(await run(s)).toBe(1);
  expect(s.github.calls).toEqual(["close:41", "close:42"]);
  expect(s.reports).toEqual([
    { kind: "issue_closed", number: 41 },
    { kind: "issue_closed", number: 42 },
  ]);
});

test("a group whose step fails does not hold back the next one", async () => {
  const s = stand({ action: "close_issues", issues: [41] });
  s.jobs.unshift({ ...s.jobs[0], code: "g0", action: "merge", pr_number: 9, head: H });
  s.github.pullState = async (n) => {
    if (n === 9) throw new Error("GitHub is down");
    return { state: "open", base: "main" };
  };
  expect(await run(s)).toBe(1);
  expect(s.said.join("\n")).toContain("g0: the merge step waits");
  expect(s.reports).toEqual([{ kind: "issue_closed", number: 41 }]);
});

test("paths named by a check's output are found", () => {
  expect(pathsIn("FAIL src/page.ts:3 expected\nsee ./docs/a.md and index.html.")).toEqual([
    "src/page.ts",
    "docs/a.md",
    "index.html",
  ]);
});

const job = {
  project: "shop",
  project_id: "P1",
  code: "g1",
  branch: "hmu/group/g1",
  head: H,
  diff: "the whole diff",
  requests: [{ code: "site", title: "Site", issue_number: 41 }],
  tickets: [{ ticket: "site#1", files: ["src/page.ts"] }],
};

function client(refuse = 0): { c: Client; posts: Obj[] } {
  const posts: Obj[] = [];
  let refused = 0;
  const c = {
    call: async (_m: string, path: string, o: { body: Obj }) => {
      if (refused < refuse) {
        refused++;
        throw ClientError.fromServer({
          code: "work.rule",
          message: "not now",
          hint: "",
          retryable: false,
          refetch: false,
          retry_after_s: null,
          docs: "",
        } as never);
      }
      posts.push({ path, ...o.body });
      return {};
    },
  } as unknown as Client;
  return { c, posts };
}

test("the review is given the whole diff, the Requests and each Ticket's files, and asks for JSON", () => {
  const p = reviewPrompt(job);
  expect(p).toContain("the whole diff");
  expect(p).toContain("[site] (issue #41) Site");
  expect(p).toContain("site#1: src/page.ts");
  expect(p).toContain('{"pass": true|false');
});

test("a pass and a finding are both sent with the head the diff was read at", async () => {
  const pass = client();
  expect(
    await reviewGroup(pass.c, job, async () => ({ text: '{"pass": true, "findings": []}' })),
  ).toBe(true);
  expect(pass.posts).toEqual([
    {
      path: "/v1/worker/projects/P1/groups/g1/review",
      head: H,
      pass: true,
      findings: [],
    },
  ]);
  const bad = client();
  const verdict =
    '{"pass": false, "findings": [{"file": "src/page.ts", "severity": "critical", "why": "No title."}]}';
  await reviewGroup(bad.c, job, async () => ({ text: `Here: ${verdict}` }));
  expect(bad.posts[0]).toMatchObject({
    pass: false,
    findings: [{ file: "src/page.ts", severity: "critical", why: "No title." }],
  });
});

test("an answer that is not a verdict is asked for again, and after three failures nothing is sent", async () => {
  const c = client();
  const texts = ["no json", '{"pass": false, "findings": []}', '{"pass": true, "findings": []}'];
  let n = 0;
  expect(await reviewGroup(c.c, job, async () => ({ text: texts[n++] ?? "" }))).toBe(true);
  expect(n).toBe(3);
  const none = client();
  expect(await reviewGroup(none.c, job, async () => ({ text: "", failed: "agent crashed" }))).toBe(
    false,
  );
  expect(none.posts).toEqual([]);
  expect(parseVerdict('{"pass": true, "findings": [{"why": "x"}]}')).toContain("severity");
  expect(parseVerdict('{"pass": true, "findings": [{"why": "x","severity":"critical"}]}')).toBe(
    "a pass has a critical finding",
  );
});

test("a verdict the server refuses is asked again with the refusal told", async () => {
  const c = client(1);
  const prompts: string[] = [];
  const ok = await reviewGroup(c.c, job, async (p) => {
    prompts.push(p);
    return { text: '{"pass": true, "findings": []}' };
  });
  expect(ok).toBe(true);
  expect(prompts[1]).toContain("Your previous answer was refused: not now");
});
