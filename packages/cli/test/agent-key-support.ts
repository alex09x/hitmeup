/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the tests of an agent on an API key share: a fake `security` that
// knows one Keychain item, a fake `claude` and a fake `codex` that behaves
// like the real one (it writes auth.json with the key into its CODEX_HOME at
// a start or a login unless config.toml there sets the ephemeral store, and
// refuses a store it does not know), a temporary HOME with the owner's
// ~/.codex and ~/.claude, and listings of folders.

import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { type KeyAgent, keyAgentOf } from "../src/agent-key.ts";
import { Job } from "../src/runner-job.ts";
import { setup } from "./detach-helpers.ts";

export const SERVICE = "hitmeup-test-key";
export const MISSING = "hitmeup-test-missing";
export const EMPTY = "hitmeup-test-empty";
/** Variables the fakes report, `<unset>` when absent. */
export const VARS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_HOME",
  "HOME",
];

const dumpVars = (file: string) =>
  VARS.map((v) => `printf '%s=%s\\n' ${v} "\${${v}-<unset>}" >> "${file}"`).join("\n");

/**
 * The fake programs in `bin`; `oldCodex` does not know the ephemeral store,
 * `ignoresKey` accepts the configuration but takes no key from the environment.
 * The fake codex snapshots the worker state `state` from inside the running
 * agent: which files hold the key, and what its own CODEX_HOME holds.
 */
function fakes(
  bin: string,
  dump: string,
  key: string,
  state: string,
  oldCodex: boolean,
  ignoresKey: boolean,
  stalls: boolean,
) {
  const security = join(bin, "security");
  writeFileSync(
    security,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${bin}/security.log"
if [ "$1" = find-generic-password ] && [ "$2" = -s ] && [ "$4" = -w ]; then
  [ "$3" = "${SERVICE}" ] && { printf '%s\\n' '${key}'; exit 0; }
  [ "$3" = "${EMPTY}" ] && { printf '\\n'; exit 0; }
fi
echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2
exit 44
`,
    { mode: 0o700 },
  );
  const claude = join(bin, "claude");
  writeFileSync(
    claude,
    `#!/bin/sh
cat > /dev/null
printf '%s\\n' "$*" > "${dump}/claude-argv.txt"
: > "${dump}/claude-env.txt"
${dumpVars(`${dump}/claude-env.txt`)}
if [ -n "$FAKE_LEAK" ]; then printf '{"key":"%s"}' "$ANTHROPIC_API_KEY" > "$CLAUDE_CONFIG_DIR/leak.json"; fi
mkdir -p "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
printf '{"ok":true}' > "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/state.json"
  [ -d ../ ] && exec 3> ../report.md && printf 'report %s\\n' "$ANTHROPIC_API_KEY" >&3
# The agent goes on running until the test lets it end: what is on disk meanwhile is looked at.
n=0
while [ -n "$FAKE_HOLD" ] && [ ! -f "$FAKE_HOLD" ] && [ "$n" -lt 100 ]; do sleep 0.1; n=$((n+1)); done
  [ -n "$FAKE_HOLD" ] && printf 'later bytes\\n' >&3
echo changed > key-agent.txt
echo "the key is $ANTHROPIC_API_KEY"
`,
    { mode: 0o700 },
  );
  const stores = oldCodex ? "file|keyring|auto" : "file|keyring|auto|ephemeral";
  const codex = join(bin, "codex");
  writeFileSync(
    codex,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${bin}/codex.log"
home="\${CODEX_HOME:-$HOME/.codex}"
store=file
if [ -f "$home/config.toml" ]; then
  v=$(sed -n 's/^cli_auth_credentials_store *= *"\\(.*\\)"$/\\1/p' "$home/config.toml")
  [ -n "$v" ] && store=$v
fi
case "$store" in
  ${stores}) ;;
  *) echo "Error loading configuration: $home/config.toml:1:30: unknown variant \\\`$store\\\`" >&2; exit 1 ;;
esac
if [ "$1" = login ] && [ "$2" = status ]; then
  if [ -f "$home/auth.json" ]; then echo "Logged in using an API key"; exit 0; fi
  echo "Not logged in"; exit 1
fi
key="\${CODEX_API_KEY:-$OPENAI_API_KEY}"
${ignoresKey ? 'key=""' : ""}
[ "$1" = login ] && key=$(cat)
if [ "$store" != ephemeral ] && [ -n "$key" ]; then
  mkdir -p "$home"; printf '{"OPENAI_API_KEY":"%s"}\\n' "$key" > "$home/auth.json"
fi
[ "$1" = login ] && exit 0
if [ -z "$key" ]; then echo "Error: Not logged in. Run \\\`codex login\\\` or set CODEX_API_KEY." >&2; exit 1; fi
# The probe of the machine: a made-up key. A Codex that takes it from the environment sends a
# request with it to the API address of its config.toml; one that stalls sends nothing.
case "$key" in hmu-probe-*)
  ${stalls ? "sleep 30; exit 0" : ""}
  url=$(sed -n 's/^openai_base_url *= *"\\(.*\\)"$/\\1/p' "$home/config.toml")
  unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
  [ -n "$url" ] && U="$url" K="$key" "${process.execPath}" -e 'await fetch(process.env.U + "/responses", { headers: { authorization: "Bearer " + process.env.K } }).catch(() => {})'
  exit 0 ;;
esac
cat > /dev/null
: > "${dump}/codex-env.txt"
${dumpVars(`${dump}/codex-env.txt`)}
# From inside the running agent: no file under the worker state holds the key, and what its own home holds.
grep -rlF -e "$key" "${state}" > "${dump}/codex-snapshot.txt" 2>/dev/null
ls -A "$home" > "${dump}/codex-home.txt"
echo changed > key-agent.txt
echo "codex ran with $CODEX_API_KEY"
`,
    { mode: 0o700 },
  );
  // An ACP adapter on the fake codex: it speaks the start of a session and runs the Codex on a prompt.
  const acp = join(bin, "codex-acp");
  writeFileSync(
    acp,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${bin}/acp.log"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1}}\\n' "$id" ;;
    *'"method":"session/new"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"s1"}}\\n' "$id" ;;
    *'"method":"session/prompt"'*)
      "${codex}" exec < /dev/null > /dev/null 2>&1
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\\n' "$id" ;;
  esac
done
`,
    { mode: 0o700 },
  );
  return { security, claude, codex, acp };
}

/** A fresh stand: a worker state with a Job, the fakes, a temporary HOME and a key agent. */
export function stand(
  over: {
    oldCodex?: boolean;
    ignoresKey?: boolean;
    stalls?: boolean;
    service?: string;
    name?: string;
  } = {},
) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "hmu-agent-key-")));
  const key = `sk-test-${randomBytes(16).toString("hex")}`;
  const [bin, dump, home, config] = ["bin", "dump", "home", "config"].map((d) => {
    const p = join(base, d);
    mkdirSync(p, { mode: 0o700 });
    return p;
  }) as [string, string, string, string];
  // The owner's own folders, which no Run may read or change.
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "config.toml"), 'model = "owner"\n');
  writeFileSync(join(home, ".codex", "auth.json"), '{"tokens":"owner"}\n');
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), '{"owner":true}\n');
  const state = join(base, "state");
  mkdirSync(state, { mode: 0o700 });
  const s = setup({ state });
  const programs = fakes(
    bin,
    dump,
    key,
    state,
    over.oldCodex === true,
    over.ignoresKey === true,
    over.stalls === true,
  );
  const offs: [string, string][] = [];
  const agent = over.name ?? "api-one";
  const keyAgent = (deps: Partial<Parameters<typeof keyAgentOf>[3]> = {}): KeyAgent =>
    keyAgentOf(agent, { keychain: over.service ?? SERVICE, budget_usd: 200 }, state, {
      programs: { security: programs.security },
      switchOff: (a, why) => offs.push([a, why]),
      ...deps,
    });
  const job = (k: KeyAgent | undefined) => new Job({ ...s.job.j, ...(k ? { key: k } : {}) });
  return {
    base,
    key,
    bin,
    dump,
    home,
    config,
    state,
    s,
    programs,
    offs,
    agent,
    own: join(state, "agent-home", agent),
    keyAgent,
    job,
  };
}

/** The variables a fake reported in `file` of the dump folder. */
export function reported(dump: string, file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(join(dump, file), "utf8").split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/** Every file under `dir` (links not followed), with a digest of its content, sorted. */
export function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory()) {
        out.push(`${relative(dir, p)}/ ${(st.mode & 0o777).toString(8)}`);
        walk(p);
      } else {
        const sum = st.isFile() ? createHash("sha256").update(readFileSync(p)).digest("hex") : "";
        out.push(`${relative(dir, p)} ${(st.mode & 0o777).toString(8)} ${st.mtimeMs} ${sum}`);
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}

/** The files under `dir` whose content holds `key`. */
export function holding(dir: string, key: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && readFileSync(p).includes(key)) out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

/** The lines a fake logged in `bin`, or none when it was never run. */
export const logged = (bin: string, name: string): string[] => {
  const p = join(bin, name);
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n") : [];
};
