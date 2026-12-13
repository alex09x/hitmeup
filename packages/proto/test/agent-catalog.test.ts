/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent catalog, its commands and the connection check, as the Rust
// tests check them (crates/hitmeup-proto/tests/agent_catalog.rs).

import { describe, expect, test } from "bun:test";
import {
  type Catalog,
  Catalog as CatalogSchema,
  CheckRequest,
  CheckResult,
  type Command,
  CREDENTIAL,
  catalogError,
  catalogToWire,
  commandDigest,
  commandError,
  concurrencyError,
  DESCRIPTION_MAX,
  matchOffered,
} from "../src/index.ts";

// biome-ignore lint/suspicious/noExplicitAny: the fixtures are free-form JSON that the tests change in place
type Json = Record<string, any>;

const agent = (): Json => ({
  name: "claude-code",
  command: { program: "/usr/local/bin/claude-agent-acp", args: ["--verbose"] },
  protocol: "acp",
  family: "anthropic",
  description: "Builds code.",
  enabled: true,
  weekly_threshold: 0.1,
  fallback_model: "sonnet",
  position: 0,
  models: [
    { id: "sonnet", enabled: true, description: "fast", price: { input_usd: 3, output_usd: 15 } },
  ],
  efforts: ["low", "medium", "high"],
});
const catalog = (a: Json): Json => ({
  agents: [a],
  concurrency: { total: 4, per_agent: { "claude-code": 2 } },
});
const parse = (v: unknown) => CatalogSchema.safeParse(v);
const withAgent = (f: (a: Json) => void) => {
  const a = agent();
  f(a);
  return parse(catalog(a)).success;
};
const parsed = (): Catalog => CatalogSchema.parse(catalog(agent()));
const cmd = (program: string, args: string[] = []): Command => ({ program, args });

describe("catalog", () => {
  test("round-trips as the Rust server writes it, and denies unknown fields", () => {
    expect(catalogToWire(parsed())).toEqual(catalog(agent()));
    expect(
      withAgent((a) => {
        a.api_key = "x";
      }),
    ).toBe(false);
    expect(
      withAgent((a) => {
        a.command.env = { A: "b" };
      }),
    ).toBe(false);
    expect(
      withAgent((a) => {
        a.models[0].token = "x";
      }),
    ).toBe(false);
    expect(
      CheckResult.safeParse({ answered: true, version: "1.2", models: [{ id: "m" }], extra: 1 })
        .success,
    ).toBe(false);
    expect(CheckRequest.safeParse({ agent: "a", digest: "d", x: 1 }).success).toBe(false);
  });

  test("only low, medium and high are efforts, each once", () => {
    for (const bad of ["xhigh", "max", "minimal", "High", ""]) {
      expect(
        withAgent((a) => {
          a.efforts = [bad];
        }),
      ).toBe(false);
    }
    expect(CheckResult.safeParse({ answered: true, efforts: ["ultra"] }).success).toBe(false);
    expect(
      withAgent((a) => {
        a.efforts = ["low", "low"];
      }),
    ).toBe(false);
  });
});

describe("commands", () => {
  test("a command is a path and plain arguments", () => {
    expect(commandError(cmd("/opt/bin/codex-acp", ["--model=x", "-v"]))).toBeUndefined();
    expect(commandError(cmd("/opt/bin/a", ["--prompt", ""]))).toBeUndefined();
    const bad: Command[] = [
      cmd("sh -c ls"),
      cmd("/bin/ls;rm"),
      cmd("/bin/a", ["a|b"]),
      cmd("/bin/a", ["$(id)"]),
      cmd("/bin/a", ["`id`"]),
      cmd("/bin/a", ["a", ">out"]),
      cmd("/bin/a", ["KEY=value"]),
      cmd("FOO=1"),
      cmd("/bin/a", ["--api-key=abc"]),
      cmd("/bin/a", ["--token"]),
      cmd("/bin/a", ["--client-secret", "x"]),
      cmd("/bin/a", ["--client-secret=x"]),
      cmd("/bin/a", ["--my_github_token=x"]),
      cmd("/bin/a", ["--env=FOO=bar"]),
      cmd("/bin/a", ["--config=sk-proj-123456"]),
      cmd("/bin/a", ["--token=1"]),
      cmd("/bin/a", ["--token", "1"]),
      cmd("/bin/a", ["--API_KEY=x"]),
      cmd("/bin/a", ["--Api-Key", "x"]),
      cmd("/bin/a", ["--auth_token", "x"]),
      cmd("/bin/a", ["-Api_Key=x"]),
      cmd("/bin/a", ["--passwd", "x"]),
      cmd("/bin/a", ["--Credential=1"]),
      cmd("/bin/a", ["--auth", "1"]),
      cmd("/bin/a", ["--bearer=1"]),
      cmd("/bin/a", ["--SECRET", "1"]),
      cmd("/bin/a", ["--config=AKIAIOSFODNN7EXAMPLE"]),
      cmd("/bin/a", ["--profile=Zk3Lm9Qw7Xc2Vb5Nh8JdPq4Rt6Yu1Wxz"]),
      cmd("/bin/a", ["--profile", "Zk3Lm9Qw7Xc2Vb5Nh8JdPq4Rt6Yu1Wxz"]),
      cmd("/bin/a", ["Zk3Lm9Qw7Xc2Vb5Nh8JdPq4Rt6Yu1Wxz"]),
      cmd("/bin/a", ["xoxb-1"]),
      cmd("/bin/a", ["ghu_abc"]),
      cmd("/bin/a", ["--x", "glpat-abc"]),
      cmd("/bin/a", ["--x=npm_abc"]),
      cmd("/bin/a", ["--x", "hf_abc"]),
      cmd("/bin/a", ["--password=x"]),
      cmd("/bin/a", ["-e"]),
      cmd("/bin/a", ["line\nbreak"]),
      cmd("/bin/../a"),
      cmd("/bin/sh", ["-c", "whoami"]),
      cmd("/usr/bin/env", ["codex-acp"]),
      cmd("/bin/bash"),
      cmd(""),
    ];
    for (const c of bad) expect(commandError(c)).toBeDefined();
    const fine = [
      ["acp"],
      ["--verbose"],
      ["agent-full-access"],
      ["/srv/a/agent/config.toml"],
      ["-p", "x"],
      ["--monkey"],
      ["--keyboard", "us"],
      ["--author=me"],
      ["--authority", "x"],
      ["--tokens=3"],
      ["--keys"],
      ["--passphrase", "x"],
      ["--login", "me"],
      ["--username=me"],
      ["--pass_word=x"],
      ["-v", "--no-color", ""],
      ["--model", "opus"],
      ["--model=opus", "--quiet"],
      ["--x", "1", "--y", ""],
      ["--model", "claude-sonnet-4-5-20250929"],
      ["--model=gpt-5.1-codex", "--package=npm:@scope/pkg"],
      ["--config", "/srv/a/agent/config.toml"],
      ["--permission-mode", "acceptEdits"],
      ["--sandbox", "workspace-write"],
      ["--sandbox=danger-full-access"],
      ["--effort", "medium"],
      ["--foo", "hunter2"],
      ["--foo=123456"],
      ["--foo=orange"],
      ["--foo", "Xy12Zz"],
      ["--profile", "Zk3Lm9Qw7Xc2Vb5Nh8Jd"],
      ["--foo", "correct-horse-battery-staple"],
      ["--endpoint=https://me:pw@host"],
      ["--foo=Zk3Lm9Qw7Xc2Vb5Nh8JdPq4Rt6Yu1W"],
    ];
    for (const args of fine) expect(commandError(cmd("/a", args))).toBeUndefined();
    const secret = [
      ["--client-secret", "x"],
      ["--token=1"],
      ["--token", "1"],
      ["--api-key", "x"],
      ["--auth_token=x"],
      ["--KEY", "1"],
      ["--model=sk-proj-123456"],
      ["--foo=Zk3Lm9Qw7Xc2Vb5Nh8JdPq4Rt6Yu1Wxz"],
      ["Zk3Lm9Qw7Xc2Vb5Nh8JdPq4Rt6Yu1Wxz"],
      ["--foo", "ghp_x"],
      ["--foo", "xoxb-1"],
      ["AKIAIOSFODNN7EXAMPLE"],
    ];
    for (const args of secret) expect(commandError(cmd("/a", args))).toBe(CREDENTIAL);
    expect(commandDigest(cmd("/a"), "x")).not.toBe(commandDigest(cmd("/a", ["-v"]), "x"));
    expect(commandDigest(cmd("/a"), "x")).not.toBe(commandDigest(cmd("/a"), "y"));
  });

  test("the digest is the Rust one: each part after its length as 8 big-endian bytes", () => {
    // sha256 of 00..01 "x" 00..02 "/a"
    const want = new Bun.CryptoHasher("sha256")
      .update(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1, 120, 0, 0, 0, 0, 0, 0, 0, 2, 47, 97]))
      .digest("hex");
    expect(commandDigest(cmd("/a"), "x")).toBe(want);
  });
});

describe("names, lists and prices", () => {
  test("names are labels that fit a path segment, including script-object names", () => {
    expect(
      withAgent((a) => {
        a.name = "has space";
      }),
    ).toBe(false);
    for (const bad of [".", "..", "a/b", "a%2Fb", "a?b", "", "x".repeat(81)]) {
      expect(
        withAgent((a) => {
          a.name = bad;
        }),
      ).toBe(false);
    }
    for (const name of [
      "...",
      "a.b",
      "-x",
      "_y",
      "A1",
      "9",
      "__proto__",
      "constructor",
      "toString",
      "x.y.z",
      "x".repeat(80),
    ]) {
      const a = agent();
      a.name = name;
      const c = catalog(a);
      c.concurrency.per_agent = JSON.parse(`{${JSON.stringify(name)}: 2}`);
      const r = parse(c);
      expect(r.success).toBe(true);
      expect(Object.hasOwn(r.data?.concurrency.per_agent ?? {}, name)).toBe(true);
    }
  });

  test("descriptions, thresholds, prices and limits are bounded", () => {
    const c = parsed();
    c.concurrency.per_agent[".."] = 1;
    expect(catalogError(c)).toBeDefined();
    expect(
      withAgent((a) => {
        a.description = "two\nlines";
      }),
    ).toBe(false);
    const long = "x".repeat(DESCRIPTION_MAX);
    expect(
      withAgent((a) => {
        a.description = long;
      }),
    ).toBe(true);
    expect(
      withAgent((a) => {
        a.description = `${long}x`;
      }),
    ).toBe(false);
    expect(
      withAgent((a) => {
        a.weekly_threshold = 1.5;
      }),
    ).toBe(false);
    expect(
      withAgent((a) => {
        a.fallback_model = "missing";
      }),
    ).toBe(false);
    expect(
      withAgent((a) => {
        a.models[0].price.input_usd = -1;
      }),
    ).toBe(false);
    expect(
      withAgent((a) => {
        a.models[0].price.output_usd = 1e9;
      }),
    ).toBe(false);
    const many = Array.from({ length: 129 }, (_, i) => ({ id: `m${i}`, enabled: true }));
    expect(
      withAgent((a) => {
        a.models = many;
      }),
    ).toBe(false);
    expect(
      withAgent((a) => {
        a.models[0].description = "a\u0007b";
      }),
    ).toBe(false);
    const nan = parsed();
    (nan.agents[0]?.models[0]?.price as { input_usd: number }).input_usd = Number.NaN;
    expect(catalogError(nan)).toBeDefined();
    const ghost = parsed();
    ghost.concurrency.per_agent.ghost = 1;
    expect(catalogError(ghost)).toBeDefined();
    const k = {
      total: 4,
      per_agent: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`a${i}`, 1])),
    };
    expect(concurrencyError(k)).toBeDefined();
    expect(concurrencyError({ total: 4, per_agent: { "has space": 1 } })).toBeDefined();
    const zero = parsed();
    zero.concurrency.total = 0;
    expect(catalogError(zero)).toBeDefined();
  });
});

describe("checks", () => {
  test("a check result says why it failed", () => {
    expect(CheckResult.safeParse({ answered: true, version: "1.0" }).success).toBe(true);
    expect(CheckResult.safeParse({ answered: false }).success).toBe(false);
    expect(CheckResult.safeParse({ answered: false, reason: "timeout" }).success).toBe(true);
    expect(CheckResult.safeParse({ answered: false, reason: "boom" }).success).toBe(false);
  });
});

describe("api_key setting", () => {
  const withKey = (k: Json) => {
    const a = agent();
    a.api_key = k;
    return CatalogSchema.safeParse(catalog(a));
  };
  const why = (k: Json) => {
    const r = withKey(k);
    return r.success ? undefined : r.error.issues[0]?.message;
  };

  test("c1: a valid setting passes and is written back as it is", () => {
    const k = { keychain: "hitmeup-a", budget_usd: 150, expires_at: 1800000000 };
    const r = withKey(k);
    expect(r.success).toBe(true);
    const c = CatalogSchema.parse(catalog({ ...agent(), api_key: k }));
    const wire = catalogToWire(c) as { agents: Json[] };
    expect(wire.agents[0]?.api_key).toEqual(k);
    expect(CatalogSchema.parse(wire)).toEqual(c);
  });

  test("c3: no setting keeps the wire form and digest; budget defaults to 200", () => {
    const wire = catalogToWire(parsed()) as { agents: Json[] };
    expect("api_key" in (wire.agents[0] as Json)).toBe(false);
    const c = CatalogSchema.parse(catalog({ ...agent(), api_key: { keychain: "hitmeup-a" } }));
    expect(c.agents[0]?.api_key).toEqual({ keychain: "hitmeup-a", budget_usd: 200 });
    const a = parsed().agents[0];
    const b = c.agents[0];
    expect(commandDigest(b?.command as Command, "x")).toBe(
      commandDigest(a?.command as Command, "x"),
    );
  });

  test("c2: each bad value has its own message", () => {
    const msgs = new Set<string | undefined>();
    for (const k of [
      { keychain: "other-a" },
      { keychain: "hitmeup-a b" },
      { keychain: "hitmeup-a", budget_usd: 0 },
      { keychain: "hitmeup-a", budget_usd: -1 },
      { keychain: "hitmeup-a", budget_usd: 100001 },
      { keychain: "hitmeup-a", expires_at: 0 },
      { keychain: "hitmeup-a", expires_at: -5 },
      { keychain: "hitmeup-a", expires_at: 1.5 },
    ]) {
      const m = why(k);
      expect(m).toBeDefined();
      msgs.add(m);
    }
    expect(msgs.size).toBe(3);
    expect(why({ keychain: "hitmeup-a", budget_usd: 100000 })).toBeUndefined();
  });
});

describe("gone mark", () => {
  test("defaults to false, survives parse and the wire form", () => {
    const c = parsed();
    expect(c.agents[0]?.models[0]?.gone).toBe(false);
    const w = catalogToWire(c) as Json;
    expect("gone" in w.agents[0].models[0]).toBe(false);
    const a = agent();
    a.models[0].gone = true;
    const g = CatalogSchema.parse(catalog(a));
    expect(g.agents[0]?.models[0]?.gone).toBe(true);
    const gw = catalogToWire(g) as Json;
    expect(gw.agents[0].models[0].gone).toBe(true);
    expect(CatalogSchema.parse(gw).agents[0]?.models[0]?.gone).toBe(true);
  });
});

describe("matchOffered", () => {
  const cat = [
    { id: "claude-opus-5-5", aliases: [] },
    { id: "claude-opus-4-1", aliases: [] },
    { id: "claude-fable-5-2", aliases: [] },
    { id: "m1", aliases: ["short"] },
  ];
  test("equal ids, catalog aliases and suffixes match", () => {
    const r = matchOffered(cat, [
      { id: "claude-opus-5-5" },
      { id: "short" },
      { id: "claude-fable-5-2[1m]" },
    ]);
    expect(r.offered).toEqual(["claude-opus-5-5", "claude-fable-5-2", "m1"]);
    expect(r.gone).toEqual(["claude-opus-4-1"]);
    expect(r.new).toEqual([]);
  });
  test("an alias marks only the model it stands for", () => {
    const r = matchOffered(cat, [{ id: "opus[1m]", full: "claude-opus-4-1" }]);
    expect(r.offered).toEqual(["claude-opus-4-1"]);
    expect(r.gone).toContain("claude-opus-5-5");
  });
  test("the missing version is gone", () => {
    const r = matchOffered(cat.slice(0, 2), [{ id: "opus", full: "claude-opus-4-1" }]);
    expect(r.gone).toEqual(["claude-opus-5-5"]);
    expect(r.offered).toEqual(["claude-opus-4-1"]);
  });
  test("an unresolved alias matches no versioned model; unmatched ids are new", () => {
    const r = matchOffered(cat, [{ id: "opus" }, { id: "zzz" }]);
    expect(r.offered).toEqual([]);
    expect(r.new).toEqual(["opus", "zzz"]);
    const e = matchOffered(
      [{ id: "opus" }, { id: "x", aliases: ["sonnet"] }],
      [{ id: "opus" }, { id: "sonnet" }],
    );
    expect(e.offered).toEqual(["opus", "x"]);
  });
});
