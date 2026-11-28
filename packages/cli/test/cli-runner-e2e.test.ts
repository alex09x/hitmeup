/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu runner` against a real server, a real git remote and a stub agent
// (crates/hmu/tests/cli_runner.rs with cli_runner/activity.rs, author.rs and
// no_checks.rs): a Ready Ticket is built with no mention in any chat; the
// Runner, not the agent, takes the result, checks it in a clean copy and
// pushes it to the Run's own ref; a Run stops when its Ticket is taken
// back, and when its claim cannot be renewed in time.

import { expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { creds, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import {
  agent,
  git,
  pass,
  point,
  policy,
  results,
  shop,
  state,
  ticket,
  way,
} from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

const pageChecks = () => [
  ["test", "-f", "index.html"],
  ["grep", "-q", "<h1>", "index.html"],
];

const count = (d: string) => (existsSync(d) ? readdirSync(d).length : 0);

/** Nothing of a Run is left on this machine. */
function nothingLeft(h: Harness): void {
  const s = state(h);
  expect([count(join(s, "runs")), count(join(s, "work"))]).toEqual([0, 0]);
}

const runOf = (t: Json, n = 0) => (t.runs as Json[])[n] as Json;
const cfgFile = (h: Harness) => join(h.configDir(), "runner/shop/builder.json");
const editCfg = (h: Harness, f: (c: Json) => void) => {
  const c = JSON.parse(readFileSync(cfgFile(h), "utf8")) as Json;
  f(c);
  writeFileSync(cfgFile(h), JSON.stringify(c));
  return c;
};

test("recovery of a claim journal before its first post leaves the ticket ready", async () => {
  const h = await Harness.start();
  const remote = await shop(h, agent(h.dir, "writer", "echo test > index.html"), pageChecks());
  const dir = state(h);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claim.json"), '{"key":"before-post"}');
  const [status] = await pass(h, { HMU_WORKER_RECOVER_ONLY: "1" });
  expect(status).toBe(EXIT_OK);
  expect((await ticket(h)).state).toBe("ready");
  expect(existsSync(join(dir, "claim.json"))).toBe(false);
  expect(results(remote)).toEqual([]);
});

test("a ready ticket is built, checked and pushed with no mention", async () => {
  const h = await Harness.start();
  const mark = join(h.dir, "ran-by-git");
  // The agent writes the page, leaves a file its .gitignore names, sets up
  // its own repository to run a program, and says what it did.
  const body = [
    "echo '<h1>web</h1>' > index.html; echo build/ > .gitignore; mkdir build; echo x > build/out.o",
    `printf '#!/bin/sh\\ntouch ${mark}\\n' > .git/hooks/pre-commit; cp .git/hooks/pre-commit .git/monitor`,
    "chmod +x .git/hooks/pre-commit .git/monitor; git config core.fsmonitor .git/monitor",
    `printf 'Wrote index.html. vars: %s' "$(env | grep '^HMU_' | cut -d= -f1 | tr '\\n' ' ')" > "$HMU_RUN_REPORT"`,
    "echo 'last words on stdout'",
  ].join("\n");
  const origin = await shop(h, agent(h.dir, "agent-page", body), pageChecks());
  const cfg = editCfg(h, (c) => {
    c.provider = { tool: "fixture", model: "runner-one" };
  });
  const base = git(h.dir, ["ls-remote", "--", origin, "refs/heads/main"]);
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("of site#1: started");
  expect(out).toContain("ended; the Ticket is in review");
  // One ref, the Run's own, with the page; the base branch did not move.
  const refs = results(origin);
  expect(refs.length).toBe(1);
  const [ref, sha] = refs[0] ?? ["", ""];
  expect(ref.startsWith("refs/heads/hmu/site-1/")).toBe(true);
  // What it ignores and its .git are left out.
  expect(git(h.dir, ["--git-dir", origin, "ls-tree", "-r", "--name-only", sha])).toBe(
    ".gitignore\nREADME.md\nindex.html",
  );
  expect(git(h.dir, ["ls-remote", "--", origin, "refs/heads/main"])).toBe(base);
  // Nothing of the agent's own repository ran on the Runner's side.
  expect(existsSync(mark)).toBe(false);
  // The server has the facts from the Runner and the words from the agent.
  const t = await ticket(h);
  expect([t.state, t.waits]).toEqual(["review", "person"]);
  const run = runOf(t);
  expect(run.provider).toEqual(cfg.provider);
  expect([run.state, run.mode]).toEqual(["done", undefined]);
  expect(run.head_sha).toBe(sha);
  // Its only variable of ours.
  expect(run.report).toBe("Wrote index.html. vars: HMU_RUN_REPORT");
  const checks = (run.facts as Json).checks as Json[];
  expect(checks.length).toBe(2);
  expect(checks.every((c) => c.exit === 0)).toBe(true);
  const lines = await ok(h, ["-p", "shop", "thread", String(t.thread_id)]);
  expect(lines).toContain("Running → Review");
  expect(lines).toContain("checks passed");
  expect(lines).toContain("Its agent says: Wrote index.html.");
  // A person reads the Run with the Ticket.
  const shown = await ok(h, ["-p", "shop", "ticket", "show", "site#1"]);
  expect(shown).toContain("(1): done by @builder on laptop\n  result ");
  expect(shown).toContain("  passed: test -f index.html\n  passed: grep -q '<h1>' index.html\n");
  expect(shown).toContain("  its agent says: Wrote index.html. vars: HMU_RUN_REPORT\n");
  nothingLeft(h);
  // Nothing is Ready now: a pass does nothing.
  const [again, said] = await pass(h);
  expect([again, said.includes("started")]).toEqual([EXIT_OK, false]);
});

test("a result that fails a check goes back, and three in a row wait for a person", async () => {
  const h = await Harness.start();
  // No h1; and a file left beside the result that would make the first
  // check pass if checks ran where the agent worked.
  const stub = agent(
    h.dir,
    "agent-bad",
    "echo page > page.html; echo x > index.html; echo index.html > .gitignore",
  );
  const origin = await shop(h, stub, pageChecks());
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("ended; the Ticket is in ready");
  let t = await ticket(h);
  const checks = (runOf(t).facts as Json).checks as Json[];
  // A check sees the result only.
  expect(checks[0]?.exit).toBe(1);
  expect([checks[1]?.exit ?? null, checks[1]?.skipped, checks[1]?.tail]).toEqual([
    null,
    true,
    "A check before it failed",
  ]);
  // A failed check that said nothing shows no lines.
  expect(await ok(h, ["-p", "shop", "ticket", "show", "site#1"])).toContain(
    "  failed (1): test -f index.html\n  not run: grep -q '<h1>' index.html\n",
  );
  // The candidate is on its ref all the same, for a person to look at.
  expect(results(origin).length).toBe(1);
  // An agent that changes nothing, and one that fails: no result.
  policy(h, agent(h.dir, "agent-idle", "echo 'I looked at it.'"));
  expect((await pass(h))[1]).toContain(
    "failed (the agent changed nothing); the Ticket is in ready",
  );
  policy(h, agent(h.dir, "agent-broken", "echo oops >&2; exit 3"));
  expect((await pass(h))[1]).toContain("failed (the agent's program ended with status 3: oops)");
  // A failed check, an idle and a broken agent: no Run's folder is kept.
  expect(count(join(state(h), "work"))).toBe(0);
  t = await ticket(h);
  expect([t.state, t.waits]).toEqual(["ready", "person"]);
  // Its last words, when it wrote no report.
  expect(runOf(t, 1).report).toBe("I looked at it.");
  // It waits: no Runner takes it until a person starts it again.
  expect((await pass(h))[1]).not.toContain("started");
  expect(await ok(h, ["-p", "shop", "waiting"])).toContain("hmu -p shop ticket move site#1 ready");
  await ok(h, ["-p", "shop", "ticket", "move", "site#1", "ready"]);
  expect((await pass(h))[1]).toContain("started");
  // A Run with no result pushes nothing.
  expect(results(origin).length).toBe(1);
  nothingLeft(h);
});

/** A gated agent: it says it started, waits to be let go (or 20 s), then writes the page. */
function gated(h: Harness): string {
  const [s, g] = [join(h.dir, "started"), join(h.dir, "go")];
  return agent(
    h.dir,
    "agent-gated",
    `touch ${s}; i=0; while [ ! -f ${g} ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done\necho '<h1>web</h1>' > index.html; touch ${s}.done`,
  );
}

/** Run `args` and leave what it printed where it is (the Runner prints there meanwhile). */
async function quiet(h: Harness, args: string[]): Promise<void> {
  const code = await h.run(args);
  if (code !== EXIT_OK) throw new Error(`hmu ${args.join(" ")}: ${h.err.take()}`);
}

/** One pass with `vars`; once the agent started, `meanwhile`. The agent is let go only after. */
async function passWith(
  h: Harness,
  vars: Record<string, string>,
  meanwhile: () => Promise<void> | void,
): Promise<string> {
  const started = join(h.dir, "started");
  const run = pass(h, vars);
  const until = Date.now() + 30_000;
  while (!existsSync(started) && Date.now() < until) await Bun.sleep(50);
  expect(existsSync(started)).toBe(true);
  await meanwhile();
  const [code, out] = await run;
  expect(code).toBe(EXIT_OK);
  rmSync(started);
  return out;
}

test("a run stops when its ticket is taken back or its claim cannot be renewed", async () => {
  const h = await Harness.start();
  const origin = await shop(h, gated(h), pageChecks());
  const done = join(h.dir, "started.done");
  // A person takes the Ticket back while it runs.
  let out = await passWith(h, {}, () =>
    quiet(h, ["-p", "shop", "ticket", "move", "site#1", "ready"]),
  );
  expect(out).toContain("stopped (the Ticket was moved or taken");
  expect(out).toContain("nothing is sent");
  // The Runner is cut off from the server. It does not wait to be told that
  // its Run was given away: its own deadline stops the Run.
  const w = way(h.srv.url);
  const server = point(h, w.url);
  let cutAt = 0;
  out = await passWith(h, { HMU_RUNNER_LEASE_MS: "6000" }, () => {
    w.cut();
    cutAt = Date.now();
  });
  point(h, server);
  expect(count(join(state(h), "runs"))).toBe(1);
  expect(out).toContain("stopped (its claim could not be renewed in time)");
  // Long before the agent would end.
  expect(Date.now() - cutAt).toBeLessThan(15_000);
  // What ran was ended with the Run: it never got to write its page.
  await Bun.sleep(500);
  writeFileSync(join(h.dir, "go"), "");
  await Bun.sleep(500);
  expect(existsSync(done)).toBe(false);
  rmSync(join(h.dir, "go"));
  // Pausing ends the session. Either the renewal is refused explicitly or
  // the Runner stops at its deadline with no answer.
  h.clock.advance(11 * 60_000);
  out = await passWith(h, { HMU_RUNNER_LEASE_MS: "6000" }, () =>
    quiet(h, ["-p", "shop", "agent", "pause", "builder"]),
  );
  const gone = out.includes("stopped (the Ticket was moved or taken");
  expect(gone || out.includes("stopped (its claim could not be renewed in time)")).toBe(true);
  // Nothing was pushed.
  expect(results(origin)).toEqual([]);
  expect(count(join(state(h), "runs"))).toBe(gone ? 0 : 1);
});

/** A program named claude that prints a recorded stream-json, pausing so one batch is sent while it runs. */
function recorded(h: Harness): string {
  const bin = join(h.dir, "bin");
  mkdirSync(bin, { recursive: true });
  const line = (s: string) => `printf '%s\\n' '${s}'\n`;
  const body = [
    line(
      '{"type":"assistant","message":{"content":[{"type":"text","text":"I will write the page."}]}}',
    ),
    `printf '%s\\n' "{\\"type\\":\\"assistant\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"tool_use\\",\\"id\\":\\"t1\\",\\"name\\":\\"Write\\",\\"input\\":{\\"file_path\\":\\"$PWD/index.html\\",\\"content\\":\\"<h1>secret body</h1>\\"}}]}}"\n`,
    "printf '<h1>web</h1>\\n' > index.html\n",
    line(
      '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}',
    ),
    "sleep 3\n",
    line(
      '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"test -f index.html"}}]}}',
    ),
    line(
      '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t2","is_error":true,"content":"no"}]}}',
    ),
    line('{"type":"result","subtype":"success","result":"Wrote the page."}'),
  ].join("");
  return agent(bin, "claude", body);
}

test("a streaming program fills the run's activity while it runs", async () => {
  const h = await Harness.start();
  const program = recorded(h);
  await shop(h, program, pageChecks());
  editCfg(h, (c) => {
    c.command = [program, "-p", "--output-format", "stream-json", "--verbose"];
  });
  const [code] = await pass(h);
  expect(code).toBe(EXIT_OK);
  const t = await ticket(h);
  const a = runOf(t).activity as Json;
  expect(a.source).toBe("claude_stream");
  const entries = a.entries as Json[];
  expect(entries.map((e) => [e.kind, e.title, e.state ?? null])).toEqual([
    ["message", "I will write the page.", null],
    ["edit", "index.html", "done"],
    ["command", "test -f index.html", "failed"],
    // Then the Runner's checks of the result, in the same list.
    ["command", "test -f index.html", "done"],
    ["command", "grep -q <h1> index.html", "done"],
  ]);
  // The agent's command keeps what the tool said.
  expect(entries[2]?.output).toBe("no");
  // No file contents.
  expect(JSON.stringify(a)).not.toContain("secret body");
  // The final text of the stream is the agent's words.
  expect(runOf(t).report).toBe("Wrote the page.");
  const shown = await ok(h, ["-p", "shop", "ticket", "show", "site#1"]);
  expect(shown).toContain("  activity:\n");
  expect(shown).toContain(" command test -f index.html (failed)\n");
});

test("a program without events says so on the ticket", async () => {
  const h = await Harness.start();
  await shop(h, agent(h.dir, "plain", "echo '<h1>web</h1>' > index.html"), pageChecks());
  expect((await pass(h))[0]).toBe(EXIT_OK);
  expect(await ok(h, ["-p", "shop", "ticket", "show", "site#1"])).toContain(
    "  activity: none, its program gives no event stream\n",
  );
});

test("an ACP agent builds through the runner and its updates fill the list", async () => {
  const h = await Harness.start();
  const fixture = join(import.meta.dir, "fixtures/fixture-acp.ts");
  // A wrapper's name does not say ACP: the policy does.
  const wrapper = join(h.dir, "run-agent.sh");
  writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  await shop(h, wrapper, pageChecks());
  editCfg(h, (c) => {
    c.protocol = "acp";
  });
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const t = await ticket(h);
  expect(t.state).toBe("review");
  const run = runOf(t);
  expect((run.activity as Json).source).toBe("acp");
  expect(run.report).toBe("Wrote index.html.");
  const titles = ((run.activity as Json).entries as Json[]).map((e) => e.title);
  expect(titles).toContain("index.html");
  expect(titles).toContain("permission refused: rm -rf build");
});

/** Whether the Ticket shows a running check entry whose output has `first` and not yet `then`. */
async function seenWhileRunning(h: Harness, first: string, then: string): Promise<boolean> {
  const token = creds.load(h.configDir())?.token ?? "";
  for (let i = 0; i < 150; i++) {
    const r = await fetch(`${h.srv.url}/v1/projects/shop/requests/site/tickets/1`, {
      headers: { "Hmu-Version": "1", Authorization: `Bearer ${token}` },
    });
    if (r.ok) {
      const t = (await r.json()) as Json;
      for (const run of (t.runs as Json[] | undefined) ?? []) {
        const entries = ((run.activity as Json | undefined)?.entries as Json[] | undefined) ?? [];
        const o = (e: Json) => (typeof e.output === "string" ? e.output : "");
        if (
          entries.some((e) => e.state === "running" && o(e).includes(first) && !o(e).includes(then))
        )
          return true;
      }
    }
    await Bun.sleep(200);
  }
  return false;
}

test("a check shows its output while it runs", async () => {
  // The check sleeps 8 s (5 in Rust): a wider window to see it running on a busy machine.
  const h = await Harness.start();
  const slow = [
    "/bin/sh",
    "-c",
    "echo first line; sleep 8; echo second line; echo 'api_key=sk-live-abc123def' >&2",
  ];
  await shop(h, agent(h.dir, "plain", "echo '<h1>web</h1>' > index.html"), [slow]);
  const [ran, seen] = await Promise.all([pass(h), seenWhileRunning(h, "first line", "second")]);
  expect(ran[0]).toBe(EXIT_OK);
  // The first line was there while the check ran.
  expect(seen).toBe(true);
  const entries = ((runOf(await ticket(h)).activity as Json).entries as Json[]) ?? [];
  const check = entries.at(-1) as Json;
  expect([check.kind, check.state, check.output]).toEqual([
    "command",
    "done",
    "first line\nsecond line\napi_key=***",
  ]);
  expect(await ok(h, ["-p", "shop", "ticket", "show", "site#1"])).toContain(
    "  output:\n    | first line\n    | second line\n    | api_key=***\n",
  );
});

test("a check that writes past the cap is stopped", async () => {
  const h = await Harness.start();
  const flood = ["/bin/sh", "-c", "head -c 2000000 /dev/zero | tr '\\0' x"];
  await shop(h, agent(h.dir, "plain", "echo '<h1>web</h1>' > index.html"), [flood]);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const run = runOf(await ticket(h));
  const check = ((run.facts as Json).checks as Json[])[0] as Json;
  expect(String(check.tail)).toContain("wrote more than 1048576 bytes and was stopped");
  expect(((run.activity as Json).entries as Json[]).at(-1)?.state).toBe("failed");
});

test("the candidate keeps files and only the owner's git identity", async () => {
  const h = await Harness.start();
  const program = agent(
    h.dir,
    "committing-agent",
    `set -e
printf '<h1>Owner test</h1>\\n' > index.html
git add -- index.html
git -c user.name='Agent Fixture' -c user.email='tool@example.invalid' commit --quiet -m 'Private agent draft' -m 'Co-Authored-By: Tool <tool@example.invalid>' -m 'Generated with a tool'
`,
  );
  const repo = await shop(h, program, pageChecks());
  const base = git(h.dir, ["--git-dir", repo, "rev-parse", "main"]);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const refs = results(repo);
  expect(refs.length).toBe(1);
  const head = refs[0]?.[1] ?? "";
  expect(
    git(h.dir, ["--git-dir", repo, "log", "--format=%an%n%ae%n%cn%n%ce%n%B", `${base}..${head}`]),
  ).toBe(
    "Test Owner\nowner@example.org\nTest Owner\nowner@example.org\nWrite the page\n\nTicket: site#1",
  );
  expect(git(h.dir, ["--git-dir", repo, "show", `${head}:index.html`])).toBe("<h1>Owner test</h1>");
});

test("a ticket of a profile with no checks is built and goes to review", async () => {
  // The machine approves a profile with no checks, the agent is told no
  // Runner check follows, and its ended Run goes to Review with no check run.
  const h = await Harness.start();
  // The agent fails unless it is told to run its own tests.
  const stub = agent(
    h.dir,
    "self-testing",
    `case "$1" in
  *"No Runner check follows when you stop"*) ;;
  *) exit 9 ;;
esac
case "$1" in *"the Runner runs the checks"*) exit 10 ;; esac
echo '<h1>web</h1>' > index.html
printf 'Wrote index.html. Ran: test -f index.html (passed).' > "$HMU_RUN_REPORT"`,
  );
  const origin = await shop(h, stub, []);
  expect(await ok(h, ["-p", "shop", "profile", "show", "web"])).toContain(
    "no checks: the builder and the reviewer run the tests",
  );
  expect(
    await ok(h, ["--as", "shop/builder", "runner", "trust", "profile", "web", "--yes"]),
  ).toContain("No check command will run on this machine");
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("ended; the Ticket is in review");
  const t = await ticket(h);
  expect(t.state).toBe("review");
  const run = runOf(t);
  expect((run.facts as Json).checks).toEqual([]);
  expect(String(run.report)).toContain("Ran: test -f index.html");
  expect(results(origin).length).toBe(1);
  const lines = await ok(h, ["-p", "shop", "thread", String(t.thread_id)]);
  expect(lines).toContain("Running → Review");
  expect(lines).toContain("no checks in its profile");
});
