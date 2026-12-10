/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The GitHub link of a project repository, its working folder and its
// landing mode: what they accept, what they refuse, and the error texts.

import { describe, expect, test } from "bun:test";
import {
  ApproveBody,
  DEFAULT_LANDING,
  FOLDER_ERROR,
  GITHUB_LINK_ERROR,
  GITHUB_LOGIN_ERROR,
  GitHubRepoLink,
  LANDING_ERROR,
  LANDING_MODES,
  LandingMode,
  parseGitHubRepo,
  RejectBody,
  RepoFolder,
  RepoLink,
  RequestView,
  sameGitHubRepo,
} from "../src/index.ts";

const messages = (r: { error?: { issues: { message: string }[] } }) =>
  r.error?.issues.map((i) => i.message) ?? [];

describe("the GitHub repository link", () => {
  const CANON = "https://github.com/alex09x/prod-code";

  test("one canonical link, with or without .git or a trailing slash", () => {
    for (const s of [
      CANON,
      `${CANON}.git`,
      `${CANON}/`,
      `${CANON}.git/`,
      "https://GitHub.com/alex09x/prod-code",
    ]) {
      expect(GitHubRepoLink.parse(s)).toBe(CANON);
    }
    expect(parseGitHubRepo(`${CANON}.git`)).toEqual({
      owner: "alex09x",
      name: "prod-code",
      link: CANON,
    });
  });

  test("owner/name gives the same canonical link as the https forms", () => {
    for (const s of [
      "owner/name",
      "owner/name.git",
      "Owner/Name/",
      "https://github.com/owner/name.git",
      "https://github.com/Owner/Name/",
    ]) {
      expect(parseGitHubRepo(s)?.link).toBe("https://github.com/owner/name");
    }
    expect(GITHUB_LINK_ERROR).toContain("owner/name");
    expect(GITHUB_LINK_ERROR).toContain("https://github.com/<owner>/<name>");
  });

  test("owner and name are case-insensitive: one canonical, lower-case link", () => {
    for (const s of [
      "https://github.com/Alex09x/Prod-Code.git",
      "https://github.com/ALEX09X/PROD-CODE/",
      "https://GitHub.com/Alex09x/Prod-Code.git/",
    ]) {
      expect(GitHubRepoLink.parse(s)).toBe(CANON);
    }
    expect(GitHubRepoLink.parse("https://github.com/Alex09x/Prod-Code.git")).toBe(
      GitHubRepoLink.parse("https://github.com/alex09x/prod-code"),
    );
    expect(parseGitHubRepo("https://github.com/Alex09x/Prod-Code")).toEqual({
      owner: "alex09x",
      name: "prod-code",
      link: CANON,
    });
  });

  test("names may hold dots, hyphens and underscores", () => {
    expect(GitHubRepoLink.parse("https://github.com/Foo-Bar/my.repo_2.git")).toBe(
      "https://github.com/foo-bar/my.repo_2",
    );
    expect(GitHubRepoLink.parse("https://github.com/a/b")).toBe("https://github.com/a/b");
    expect(GitHubRepoLink.parse("https://github.com/o/x.github.io")).toBe(
      "https://github.com/o/x.github.io",
    );
  });

  test("other hosts, schemes and shapes are refused with one text", () => {
    for (const s of [
      "",
      "http://github.com/o/n",
      "a/b/c",
      "owner",
      "gitlab.com/o/n",
      "../n",
      "o/..",
      "o/.git",
      "github.com/o/n",
      "git@github.com:o/n.git",
      "ssh://git@github.com/o/n.git",
      "https://gitlab.com/o/n",
      "https://www.github.com/o/n",
      "https://github.com.evil.example/o/n",
      "https://evil.example/github.com/o/n",
      "https://user@github.com/o/n",
      "https://github.com:8443/o/n",
      "https://github.com/",
      "https://github.com/o",
      "https://github.com/o/",
      "https://github.com/o/n/extra",
      "https://github.com/o/n/tree/main",
      "https://github.com/o/n//",
      "https://github.com/o/n?x=1",
      "https://github.com/o/n#readme",
      "https://github.com//n",
      "https://github.com/-o/n",
      "https://github.com/o-/n",
      "https://github.com/o_o/n",
      "https://github.com/o/.",
      "https://github.com/o/..",
      "https://github.com/o/.git",
      "https://github.com/o/n n",
      " https://github.com/o/n",
      "https://github.com/o/n ",
      "https://github.com/o/n\n",
      `https://github.com/${"o".repeat(40)}/n`,
      `https://github.com/o/${"n".repeat(101)}`,
    ]) {
      const r = GitHubRepoLink.safeParse(s);
      expect(r.success).toBe(false);
      expect(messages(r)).toEqual([GITHUB_LINK_ERROR]);
      expect(parseGitHubRepo(s)).toBeUndefined();
    }
  });

  test("the longest owner and name are accepted", () => {
    const s = `https://github.com/${"o".repeat(39)}/${"n".repeat(100)}`;
    expect(GitHubRepoLink.parse(s)).toBe(s);
  });

  test("two links name one repository whatever the case or ending", () => {
    expect(sameGitHubRepo(`${CANON}.git`, "https://github.com/Alex09X/Prod-Code/")).toBe(true);
    expect(sameGitHubRepo(CANON, "https://github.com/alex09x/other")).toBe(false);
    expect(sameGitHubRepo(CANON, "https://gitlab.com/alex09x/prod-code")).toBe(false);
  });
});

describe("the landing mode", () => {
  test("exactly four modes, direct push by default", () => {
    expect(LANDING_MODES).toEqual(["direct", "pr_green", "pr_person", "branch"]);
    expect(DEFAULT_LANDING).toBe("direct");
    for (const m of LANDING_MODES) expect(LandingMode.parse(m)).toBe(m);
  });

  test("anything else is refused with a text that names the modes", () => {
    for (const s of ["", "Direct", "pr", "merge", "pr_merged", 1, null, undefined]) {
      const r = LandingMode.safeParse(s);
      expect(r.success).toBe(false);
      expect(messages(r)).toEqual([LANDING_ERROR]);
    }
    for (const word of ["direct", "pr_green", "pr_person", "branch"]) {
      expect(LANDING_ERROR).toContain(word);
    }
    for (const part of ["direct push", "green checks", "merged by a person", "branch only"]) {
      expect(LANDING_ERROR).toContain(part);
    }
  });
});

describe("the working folder", () => {
  test("an absolute path or one under the home folder", () => {
    for (const s of ["/Users/a/Documents/workspace/app", "~/Documents/workspace/app", "~", "/"]) {
      expect(RepoFolder.parse(s)).toBe(s);
    }
  });

  test("a relative path, an empty one, a long one or one with control characters is refused", () => {
    for (const s of [
      "",
      "app",
      "./app",
      "../app",
      " /srv/app",
      "/srv/app ",
      "/srv/a\u0000pp",
      "/srv/a\npp",
      `/${"a".repeat(1024)}`,
    ]) {
      const r = RepoFolder.safeParse(s);
      expect(r.success).toBe(false);
      expect(messages(r)).toEqual([FOLDER_ERROR]);
    }
  });
});

describe("the fields of a repository shape", () => {
  test("all three are optional; null clears; the link is made canonical", () => {
    expect(RepoLink.parse({})).toEqual({});
    expect(
      RepoLink.parse({
        github: "https://github.com/o/n.git/",
        folder: "~/w/n",
        landing: "pr_green",
      }),
    ).toEqual({ github: "https://github.com/o/n", folder: "~/w/n", landing: "pr_green" });
    expect(RepoLink.parse({ github: null, folder: null, landing: null })).toEqual({
      github: null,
      folder: null,
      landing: null,
    });
  });

  test("the issue settings are optional, logins come out in lower case, null resets", () => {
    expect(
      RepoLink.parse({
        issues_intake: true,
        trusted_authors: ["Alex09x", "dependabot[bot]"],
        issues_auto: false,
      }),
    ).toEqual({
      issues_intake: true,
      trusted_authors: ["alex09x", "dependabot[bot]"],
      issues_auto: false,
    });
    expect(
      RepoLink.parse({ issues_intake: null, trusted_authors: null, issues_auto: null }),
    ).toEqual({ issues_intake: null, trusted_authors: null, issues_auto: null });
    for (const bad of [["a b"], ["-a"], ["a-"], ["a".repeat(40)], [""], ["a/b"]]) {
      expect(RepoLink.safeParse({ trusted_authors: bad }).success).toBe(false);
    }
    expect(RepoLink.safeParse({ trusted_authors: Array(101).fill("a") }).success).toBe(false);
    expect(RepoLink.safeParse({ issues_intake: "yes" }).success).toBe(false);
  });

  test("a bad field or an unknown one is refused", () => {
    expect(RepoLink.safeParse({ github: "https://example.org/o/n" }).success).toBe(false);
    expect(RepoLink.safeParse({ folder: "rel" }).success).toBe(false);
    expect(RepoLink.safeParse({ landing: "merge" }).success).toBe(false);
    expect(RepoLink.safeParse({ branch: "main" }).success).toBe(false);
  });
});

describe("the issue settings of a repository shape", () => {
  test("accepted, normalised and cleared with null", () => {
    expect(
      RepoLink.parse({
        issues_intake: true,
        trusted_authors: ["Alex09x", "a-b"],
        issues_auto: false,
      }),
    ).toEqual({ issues_intake: true, trusted_authors: ["alex09x", "a-b"], issues_auto: false });
    expect(
      RepoLink.parse({ issues_intake: null, trusted_authors: null, issues_auto: null }),
    ).toEqual({
      issues_intake: null,
      trusted_authors: null,
      issues_auto: null,
    });
    expect(RepoLink.parse({ trusted_authors: [] })).toEqual({ trusted_authors: [] });
  });

  test("malformed logins are refused with one clear text", () => {
    for (const s of ["", "-a", "a-", "a_b", "a b", "a/b", "@a", "a".repeat(40)]) {
      const r = RepoLink.safeParse({ trusted_authors: [s] });
      expect(r.success).toBe(false);
      expect(messages(r)).toEqual([GITHUB_LOGIN_ERROR]);
    }
    expect(RepoLink.safeParse({ trusted_authors: [1] }).success).toBe(false);
    expect(RepoLink.safeParse({ trusted_authors: "a" }).success).toBe(false);
    expect(RepoLink.safeParse({ issues_intake: "yes" }).success).toBe(false);
    expect(RepoLink.safeParse({ issues_auto: 1 }).success).toBe(false);
    expect(RepoLink.safeParse({ trusted_authors: Array(101).fill("a") }).success).toBe(false);
  });
});

describe("the issue fields of a Request", () => {
  const old = {
    id: "r1",
    code: "site",
    title: "t",
    text: "w",
    state: "inbox",
    rev: 2,
    may_post: true,
  };

  test("optional: an old payload parses and keeps all its fields", () => {
    expect(RequestView.parse(old)).toEqual(old);
  });

  test("new fields are carried next to the existing ones", () => {
    const full = {
      ...old,
      issue_url: "https://github.com/o/n/issues/7",
      issue_number: 7,
      issue_author: "bob",
      approval: "pending" as const,
    };
    expect(RequestView.parse(full)).toEqual(full);
    const none = { ...old, issue_url: null, issue_number: null, issue_author: null };
    expect(RequestView.parse(none)).toEqual(none);
    expect(RequestView.safeParse({ ...old, approval: "maybe" }).success).toBe(false);
    expect(RequestView.safeParse({ ...old, issue_number: 0 }).success).toBe(false);
  });

  test("approve and reject bodies take an optional revision", () => {
    for (const B of [ApproveBody, RejectBody]) {
      expect(B.parse({})).toEqual({});
      expect(B.parse({ if_rev: 3, note: "ok" })).toEqual({ if_rev: 3, note: "ok" });
      expect(B.safeParse({ if_rev: 1.5 }).success).toBe(false);
      expect(B.safeParse({ if_rev: "3" }).success).toBe(false);
      expect(B.safeParse({ extra: 1 }).success).toBe(false);
    }
  });
});
