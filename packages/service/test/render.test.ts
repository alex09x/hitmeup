/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { describe, expect, test } from "bun:test";
import { renderPlist, renderUnit, type ServiceSpec } from "../src/index.ts";

const base: ServiceSpec = {
  label: "sh.hitmeup.hmud",
  programArguments: ["/usr/local/bin/hmud", "serve", "--config", "/etc/hmu/server.toml"],
  environment: { PATH: "/usr/bin:/bin", HMU_CONFIG_DIR: "/home/a/.config/hmu" },
  logPath: "/home/a/.local/state/hmud.log",
};

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>sh.hitmeup.hmud</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/hmud</string>
    <string>serve</string>
    <string>--config</string>
    <string>/etc/hmu/server.toml</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/bin:/bin</string>
    <key>HMU_CONFIG_DIR</key>
    <string>/home/a/.config/hmu</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>SoftResourceLimits</key>
  <dict>
    <key>NumberOfFiles</key>
    <integer>65536</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>/home/a/.local/state/hmud.log</string>
  <key>StandardErrorPath</key>
  <string>/home/a/.local/state/hmud.log</string>
</dict>
</plist>
`;

const UNIT = `[Unit]
Description=sh.hitmeup.hmud

[Service]
Type=simple
ExecStart="/usr/local/bin/hmud" "serve" "--config" "/etc/hmu/server.toml"
Environment="PATH=/usr/bin:/bin"
Environment="HMU_CONFIG_DIR=/home/a/.config/hmu"
Restart=always
RestartSec=10
LimitNOFILE=65536
StandardOutput=append:/home/a/.local/state/hmud.log
StandardError=append:/home/a/.local/state/hmud.log

[Install]
WantedBy=default.target
`;

describe("renderPlist", () => {
  test("whole text for a fixed input", () => {
    expect(renderPlist(base)).toBe(PLIST);
  });

  test("escapes spaces, &, <, > and quotes", () => {
    const text = renderPlist({
      ...base,
      programArguments: ["/Apps/My Tools/hmud", "--name", `a&b<c>"d"'e'`],
      environment: { PATH: "/a b:/c&d" },
      logPath: "/Users/a b/logs & more/<x>.log",
    });
    expect(text).toContain("<string>/Apps/My Tools/hmud</string>");
    expect(text).toContain("<string>a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;</string>");
    expect(text).toContain("<string>/a b:/c&amp;d</string>");
    expect(text).toContain("<string>/Users/a b/logs &amp; more/&lt;x&gt;.log</string>");
    expect(text).not.toContain("HMU_CONFIG_DIR");
  });

  test("refuses a relative executable or log path", () => {
    expect(() => renderPlist({ ...base, programArguments: ["hmud"] })).toThrow("absolute");
    expect(() => renderPlist({ ...base, logPath: "hmud.log" })).toThrow("absolute");
  });
});

describe("renderUnit", () => {
  test("whole text for a fixed input", () => {
    expect(renderUnit(base)).toBe(UNIT);
  });

  test("a description line is used when given", () => {
    expect(renderUnit({ ...base, description: "hitmeup server" })).toContain(
      "Description=hitmeup server\n",
    );
  });

  test("quotes spaces, quotes, backslashes, % and $", () => {
    const text = renderUnit({
      ...base,
      programArguments: ["/opt/My Tools/hmud", "--name", `a "b" \\ 100% $HOME`],
      environment: { PATH: "/a b:/c&d<e>", HMU_CONFIG_DIR: `/x/"y"/100%` },
      logPath: "/var/my logs/100%.log",
    });
    expect(text).toContain(
      `ExecStart="/opt/My Tools/hmud" "--name" "a \\"b\\" \\\\ 100%% $$HOME"\n`,
    );
    expect(text).toContain(`Environment="PATH=/a b:/c&d<e>"\n`);
    expect(text).toContain(`Environment="HMU_CONFIG_DIR=/x/\\"y\\"/100%%"\n`);
    expect(text).toContain("StandardOutput=append:/var/my logs/100%%.log\n");
  });

  test("refuses a newline in a value", () => {
    expect(() => renderUnit({ ...base, programArguments: ["/bin/x", "a\nb"] })).toThrow("control");
  });
});

describe("renderers write only PATH and HMU_CONFIG_DIR", () => {
  test("extra properties on the environment object never reach the job", () => {
    const extra = {
      PATH: "/usr/bin:/bin",
      HMU_CONFIG_DIR: "/home/a/.config/hmu",
      HMU_TOKEN: "s3cret",
      SSH_AUTH_SOCK: "/tmp/agent",
    };
    const spec: ServiceSpec = { ...base, environment: extra };
    for (const text of [renderPlist(spec), renderUnit(spec)]) {
      expect(text).not.toContain("HMU_TOKEN");
      expect(text).not.toContain("s3cret");
      expect(text).not.toContain("SSH_AUTH_SOCK");
    }
    expect(renderPlist(spec)).toBe(renderPlist(base));
    expect(renderUnit(spec)).toBe(renderUnit(base));
  });
});
