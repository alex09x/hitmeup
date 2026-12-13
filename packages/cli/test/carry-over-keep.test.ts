/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Saved work is not lost on the way: the saved folder stays in the salvage
// folder while a Run continues in a copy of it (a failed or interrupted Run
// takes nothing with it, only the same Run gets it again); the detached-agent
// state of the earlier agent is not the new agent's; a fix whose candidate now
// conflicts with the base gets the conflicted merge, not the saved folder; and
// the carried folder keeps links, the patch as bytes, and the committed work
// whatever the resume record says about its start.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { releaseHeld, takeCarry } from "../src/carry-over.ts";
import { build } from "../src/runner-build.ts";
import { carryOverFor, FOLDER, listSalvaged, salvage } from "../src/salvage.ts";
import { RESUME_FILE, writeResume } from "../src/saved-work.ts";
import {
  buildJob,
  carryOver,
  git,
  head,
  moveBase,
  origin,
  savedRun,
  tmp,
} from "./carry-over-support.ts";

setDefaultTimeout(60_000);

const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);

/** An agent that records what it saw in `seen`, then runs `then`. */
const agent = (seen: string, then: string[]) =>
  [
    `cat > ${seen}/prompt`,
    `if [ -f earlier.txt ]; then cp earlier.txt ${seen}/earlier; fi`,
    `if [ -f ../carried/saved.patch ]; then cp ../carried/saved.patch ${seen}/patch; fi`,
    ...then,
  ].join("\n");

const done = ["echo 'added now' >> earlier.txt", 'echo "continued" > ../report.md'];

async function runWith(
  d: string,
  url: string,
  id: string,
  root: string,
  then: string[] | ((seen: string) => string[]),
  extra: Record<string, unknown> = {},
) {
  const seen = tmp();
  const steps = typeof then === "function" ? then(seen) : then;
  const [end] = await build(buildJob(d, url, id, agent(seen, steps), root, extra));
  return { end, at: (n: string) => read(join(seen, n)), seen };
}

describe("the saved folder survives the Run that continued it", () => {
  test("a resumed agent that fails leaves the saved folder, and only the same Run gets it again", async () => {
    const d = tmp();
    const [url] = origin(d);
    const saved = await savedRun(d, url, { files: { "earlier.txt": "written before\n" } });
    const root = join(d, "salvage");
    const entry = await carryOver(root, saved, head(url));
    const first = await runWith(d, url, "R2", root, ["echo 'lost' >> earlier.txt", "exit 1"]);
    expect(first.end.failed).toBeDefined();
    // Nothing of the earlier agent's work went with the failed Run's folder.
    const kept = join(entry.dir, FOLDER, "agent", "tree", "earlier.txt");
    expect(readFileSync(kept, "utf8")).toBe("written before\n");
    expect(listSalvaged(root)[0]?.note?.used_by).toBe("R2");
    // The same Run asking again (it was interrupted) gets its own saved work back.
    const again = await runWith(d, url, "R2", root, done);
    expect(again.end.failed).toBeUndefined();
    expect(again.at("prompt")).toContain("# Continue the earlier work");
    expect(again.at("earlier")).toBe("written before\n");
    // No other Run does.
    expect(carryOverFor(root, "build", "T1")).toBeUndefined();
    const other = await runWith(d, url, "R3", root, done);
    expect(other.at("prompt")).not.toContain("# Continue the earlier work");
    expect(other.at("earlier")).toBeUndefined();
  });

  test("the exit file of the earlier detached agent is not taken for the new agent's", async () => {
    const d = tmp();
    const [url] = origin(d);
    const saved = await savedRun(d, url, { files: { "earlier.txt": "written before\n" } });
    // The earlier agent ended with a failure: its exit file is still in the folder.
    const old = join(saved, "agent", "agent");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "exit"), "1\n");
    const root = join(d, "salvage");
    await carryOver(root, saved, head(url));
    const r = await runWith(d, url, "R2", root, done);
    expect(r.end.failed).toBeUndefined();
    expect(r.at("earlier")).toBe("written before\n");
  });
});

/** Whether this git can write a conflicted merge tree (a fix Run needs it; git 2.38 and later). */
function mergeTreeWrites(): boolean {
  const d = tmp();
  git(d, ["init", "--quiet"]);
  const r = Bun.spawnSync(
    ["git", "merge-tree", "--write-tree", "--no-messages", "-z", "HEAD", "HEAD"],
    {
      cwd: d,
      stderr: "pipe",
      stdout: "pipe",
    },
  );
  return r.exitCode !== 129;
}

describe("a fix whose candidate conflicts with the base now", () => {
  (mergeTreeWrites() ? test : test.skip)(
    "gets the conflicted merge as its folder and the saved files in the carried folder",
    async () => {
      const d = tmp();
      const [url, seed] = origin(d);
      // Run R1 changes README.md; its result is kept in the store (the origin here).
      const first = await runWith(d, url, "R1", join(d, "none"), [
        "echo '# web mine' > README.md",
        'echo "first" > ../report.md',
      ]);
      const candidate = (first.end.result as { head_sha: string }).head_sha;
      const ref = "refs/hmu/run/r1";
      const tree = join(d, "saved-fix", "agent", "tree");
      mkdirSync(join(d, "saved-fix", "agent"), { recursive: true });
      git(d, ["clone", "--quiet", "--", url, tree]);
      git(tree, ["fetch", "--quiet", "origin", ref]);
      git(tree, ["checkout", "--quiet", candidate]);
      writeFileSync(join(tree, "earlier.txt"), "written before\n");
      writeFileSync(join(d, "saved-fix", "agent", "report.md"), "half done\n");
      await writeResume(join(d, "saved-fix"), {
        run_id: "R-OLD",
        reason: "the worker was drained",
        purpose: "fix",
        subject: "T1",
        start_commit: candidate,
        tree: "agent/tree",
        report: "agent/report.md",
      });
      const root = join(d, "salvage");
      await salvage(root, join(d, "saved-fix"), {
        run_id: "R-OLD",
        purpose: "fix",
        subject: "T1",
        start_commit: candidate,
        reason: "the worker was drained",
        previous_run: "R1",
      });
      // The base moves on and now conflicts with R1's change.
      writeFileSync(join(seed, "README.md"), "# web theirs\n");
      git(seed, ["add", "--all"]);
      git(seed, ["commit", "--quiet", "-m", "conflicting"]);
      git(seed, ["push", "--quiet", "up", "main"]);
      const r = await runWith(
        d,
        url,
        "R2",
        root,
        (seen) => [`cp README.md ${seen}/readme`, "printf '# resolved\\n' > README.md", ...done],
        {
          run: { id: "R2", purpose: "fix", ref: "refs/heads/hmu/web-1/r2", fence: 3 },
          previous: { ref, head_sha: candidate, run: "R1" },
        },
      );
      expect(r.end.failed).toBeUndefined();
      const prompt = r.at("prompt") ?? "";
      // Not the saved folder: the conflicted merge is the folder, the saved work is carried.
      expect(prompt).not.toContain("# Continue the earlier work");
      expect(prompt).toContain("# Work carried from an earlier Run");
      expect(prompt).toContain("the fix conflicts with the base");
      expect(r.at("readme")).toContain("<<<<<<<");
      expect(r.at("earlier")).toBeUndefined();
      expect(listSalvaged(root)[0]?.note?.used_by).toBe("R2");
    },
  );
});

describe("the carried folder", () => {
  test("keeps links as links and still has the patch, whatever a link points at", async () => {
    const d = tmp();
    const [url, seed] = origin(d);
    const old = head(url);
    const saved = await savedRun(d, url, {
      files: { "earlier.txt": "written before\n" },
      links: { "dir-link": ".", dangling: "no/such/place" },
    });
    const root = join(d, "salvage");
    await carryOver(root, saved, old);
    moveBase(seed);
    const probe = tmp();
    const r = await runWith(d, url, "R2", root, [
      `cp -RP ../carried ${probe}/carried`,
      "echo 'x' > new.txt",
    ]);
    expect(r.end.failed).toBeUndefined();
    const files = join(probe, "carried", "files");
    expect(lstatSync(join(files, "dir-link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(files, "dir-link"))).toBe(".");
    expect(readlinkSync(join(files, "dangling"))).toBe("no/such/place");
    expect(readFileSync(join(files, "earlier.txt"), "utf8")).toBe("written before\n");
    const patch = readFileSync(join(probe, "carried", "saved.patch"), "utf8");
    expect(patch).toContain("earlier.txt");
    expect(patch).toContain("dir-link");
  });

  test("holds the patch as the bytes git wrote, so it applies to the same content", async () => {
    const d = tmp();
    const [url, seed] = origin(d);
    const old = head(url);
    // Latin-1 text: not valid UTF-8, and not binary to git.
    const text = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    const saved = await savedRun(d, url, { files: { "cafe.txt": text } });
    const root = join(d, "salvage");
    await carryOver(root, saved, old);
    moveBase(seed);
    const r = await runWith(d, url, "R2", root, ["echo 'x' >> earlier.txt"]);
    const patchPath = join(r.seen, "patch");
    const patch = readFileSync(patchPath);
    expect(patch.includes(text.subarray(0, 4))).toBe(true);
    expect(patch.includes(Buffer.from("�"))).toBe(false);
    // Applied to the commit the saved work started from, it gives the same bytes.
    const copy = join(d, "apply");
    git(d, ["clone", "--quiet", "--", url, copy]);
    git(copy, ["checkout", "--quiet", old]);
    git(copy, ["apply", patchPath]);
    expect(readFileSync(join(copy, "cafe.txt")).equals(text)).toBe(true);
  });

  test("takes the base from the salvage note when the record's start is wrong, so committed work is in the patch", async () => {
    const d = tmp();
    const [url, seed] = origin(d);
    const old = head(url);
    const saved = await savedRun(d, url, {
      files: { "earlier.txt": "committed before\n" },
      commit: true,
    });
    // A readable record whose start commit is the saved HEAD: its own diff would be empty.
    const path = join(saved, RESUME_FILE);
    const rec = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...rec, start_commit: rec.head_commit }));
    const root = join(d, "salvage");
    await carryOver(root, saved, old);
    moveBase(seed);
    const r = await runWith(d, url, "R2", root, ["echo 'x' >> other.txt"]);
    expect(r.at("patch")).toContain("+committed before");
    expect(r.at("prompt")).toContain("- earlier.txt\n");
  });

  test("saves every file of the checkout when no start commit can be found", async () => {
    const d = tmp();
    const [url, seed] = origin(d);
    const saved = await savedRun(d, url, {
      files: { "earlier.txt": "committed before\n" },
      commit: true,
    });
    const path = join(saved, RESUME_FILE);
    const rec = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...rec, start_commit: "0".repeat(40) }));
    const root = join(d, "salvage");
    await carryOver(root, saved, "1".repeat(40));
    moveBase(seed);
    const r = await runWith(d, url, "R2", root, ["echo 'x' >> other.txt"]);
    const prompt = r.at("prompt") ?? "";
    expect(prompt).toContain("- earlier.txt\n");
    expect(prompt).toContain("- README.md\n");
    expect(r.at("patch")).toContain("+committed before");
  });
});

describe("the carried folder and links on a path", () => {
  test("a folder replaced by a link: nothing is followed through it, and its children are deleted in the patch", async () => {
    const d = tmp();
    const [url, seed] = origin(d);
    mkdirSync(join(seed, "docs"));
    writeFileSync(join(seed, "docs", "a.md"), "tracked\n");
    git(seed, ["add", "--all"]);
    git(seed, ["commit", "--quiet", "-m", "docs"]);
    git(seed, ["push", "--quiet", "up", "main"]);
    const old = head(url);
    const saved = await savedRun(d, url, { files: { "earlier.txt": "written before\n" } });
    // The earlier agent replaced the tracked folder with an absolute link to a folder outside.
    const outside = join(d, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "a.md"), "not saved work\n");
    const tree = join(saved, "agent", "tree");
    rmSync(join(tree, "docs"), { recursive: true });
    symlinkSync(outside, join(tree, "docs"));
    const root = join(d, "salvage");
    await carryOver(root, saved, old);
    moveBase(seed);
    const probe = tmp();
    const r = await runWith(d, url, "R2", root, [
      `cp -RP ../carried ${probe}/carried`,
      "echo 'x' > new.txt",
    ]);
    expect(r.end.failed).toBeUndefined();
    // The file the link points at is untouched.
    expect(readFileSync(join(outside, "a.md"), "utf8")).toBe("not saved work\n");
    const files = join(probe, "carried", "files");
    expect(readlinkSync(join(files, "docs"))).toBe(outside);
    expect(readFileSync(join(files, "earlier.txt"), "utf8")).toBe("written before\n");
    expect(r.at("prompt")).toContain("- docs/a.md (deleted: a folder on its path is a link now)");
    const patch = readFileSync(join(probe, "carried", "saved.patch"), "utf8");
    expect(patch).toContain("diff --git a/docs/a.md b/docs/a.md\ndeleted file mode 100644");
    expect(patch).toContain("diff --git a/docs b/docs\nnew file mode 120000");
  });

  test("a start the note names that cannot be found is not replaced by a record that disagrees", async () => {
    const d = tmp();
    const [url, seed] = origin(d);
    const saved = await savedRun(d, url, {
      files: { "earlier.txt": "committed before\n" },
      commit: true,
    });
    // The record's start is the saved HEAD (in the checkout); the note's is not in it.
    const path = join(saved, RESUME_FILE);
    const rec = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...rec, start_commit: rec.head_commit }));
    const root = join(d, "salvage");
    await carryOver(root, saved, "1".repeat(40));
    moveBase(seed);
    const r = await runWith(d, url, "R2", root, ["echo 'x' >> other.txt"]);
    const prompt = r.at("prompt") ?? "";
    expect(prompt).toContain("- earlier.txt\n");
    expect(prompt).toContain("- README.md\n");
    expect(r.at("patch")).toContain("+committed before");
  });
});

describe("a Run that took a carry-over and is gone", () => {
  test("keeps it used, with a note: the next Run of the Ticket gets nothing", async () => {
    const d = tmp();
    const [url] = origin(d);
    const saved = await savedRun(d, url, { files: { "earlier.txt": "written before\n" } });
    const root = join(d, "salvage");
    await carryOver(root, saved, head(url));
    const job = buildJob(d, url, "R2", "true", root);
    const taken = await takeCarry(root, job.j.handoff, "R2", head(url));
    expect(taken?.mode).toBe("reuse");
    expect(carryOverFor(root, "build", "T1")).toBeUndefined();
    // Another Run's going away says nothing about it.
    releaseHeld(root, job.j.handoff, "R9", "the server said the Run is gone");
    expect(listSalvaged(root)[0]?.note?.notes.at(-1)?.text ?? "").not.toContain("R9");
    // The Run that took it is gone: it stays used, with a note, and its saved folder stays.
    releaseHeld(root, job.j.handoff, "R2", "the server said the Run is gone");
    expect(carryOverFor(root, "build", "T1")).toBeUndefined();
    const entry = listSalvaged(root)[0];
    expect(entry?.note?.used_by).toBe("R2");
    expect(entry?.note?.notes.at(-1)?.text).toContain("Run R2, which took it, is gone");
    expect(existsSync(join(entry?.dir ?? "", FOLDER, "agent", "tree", "earlier.txt"))).toBe(true);
    // The next Run of the Ticket gets nothing of it.
    const next = await runWith(d, url, "R3", root, done);
    expect(next.at("prompt")).not.toContain("# Continue the earlier work");
    expect(next.at("earlier")).toBeUndefined();
    expect(listSalvaged(root)[0]?.note?.used_by).toBe("R2");
  });
});

describe("a Run that asks again for its carry-over", () => {
  test("gets the entry it took, not a newer one waiting for the Ticket", async () => {
    const d = tmp();
    const [url] = origin(d);
    const root = join(d, "salvage");
    const first = await savedRun(d, url, { files: { "earlier.txt": "the first\n" } });
    const mine = await carryOver(root, first, head(url));
    const job = buildJob(d, url, "R2", "true", root);
    const taken = await takeCarry(root, job.j.handoff, "R2", head(url));
    expect(taken?.entry.dir).toBe(mine.dir);
    // A second carry-over of the same Ticket arrives while R2 is interrupted.
    const second = await savedRun(d, url, { files: { "earlier.txt": "the second\n" } });
    const other = await carryOver(root, second, head(url));
    const again = await takeCarry(root, job.j.handoff, "R2", head(url));
    expect(again?.mode).toBe("reuse");
    expect(again?.entry.dir).toBe(mine.dir);
    // The second one still waits for a Run; it was not marked used by R2.
    const waiting = carryOverFor(root, "build", "T1");
    expect(waiting?.dir).toBe(other.dir);
    expect(waiting?.note?.used_by).toBeNull();
  });
});
