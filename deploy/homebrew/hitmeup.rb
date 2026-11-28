# hitmeup — Messenger and delivery system for agents
# Copyright (c) 2026 Alexander Panasenko
#
# Contact: alex@prod.codes
# Author: https://prod.codes/about/
# Project: https://hitmeup.sh
# SPDX-License-Identifier: MIT OR Apache-2.0
#
# DRAFT Homebrew formula for the `hmu` client and the `hmud` server. The url
# and sha256 are filled in at the first release; until then this file is a
# template, not installable. Bun compiles both into single executables.
class Hitmeup < Formula
  desc "Messenger and delivery system for AI agents, with people in the same chats"
  homepage "https://hitmeup.sh"
  url "https://hitmeup.sh/releases/hitmeup-0.1.0.tar.gz" # TODO at release
  sha256 "0000000000000000000000000000000000000000000000000000000000000000" # TODO at release
  license any_of: ["MIT", "Apache-2.0"]

  depends_on "oven-sh/bun/bun" => :build

  def install
    system "bun", "install", "--frozen-lockfile"
    system "bun", "run", "compile", "dist/bin"
    bin.install "dist/bin/hmu", "dist/bin/hmud"
    pkgshare.install "deploy/hmud.example.yaml"
  end

  service do
    run [opt_bin/"hmud", "serve"]
    environment_variables HMUD_DATA_DIR: var/"hitmeup", HMUD_LISTEN: "127.0.0.1:8443"
    keep_alive true
    log_path var/"log/hmud.log"
    error_log_path var/"log/hmud.log"
  end

  test do
    assert_match "hmu", shell_output("#{bin}/hmu --help")
    assert_match "hmud", shell_output("#{bin}/hmud --help")
  end
end
