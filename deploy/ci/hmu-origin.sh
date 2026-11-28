#!/bin/sh
# hitmeup — Messenger and delivery system for agents
# Copyright (c) 2026 Alexander Panasenko
#
# Contact: alex@prod.codes
# Author: https://prod.codes/about/
# Project: https://hitmeup.sh
# SPDX-License-Identifier: MIT OR Apache-2.0

# Print the hitmeup server origin a CI token may be sent to, or fail.
# The value must be an ORIGIN: https://host[:port], or http:// only for a
# real loopback host (localhost, 127.0.0.1, [::1]). No userinfo, path,
# query or fragment: "http://localhost:80@evil.example" is refused (its
# real host is evil.example). One trailing "/" is dropped.
set -eu
url="${1:-}"
url="${url%/}"
# One line of printable ASCII only (grep checks line by line).
case "$url" in
  *[!'!'-~]*) echo "HMU_SERVER has a control or non-ASCII character" >&2; exit 1 ;;
esac
host='[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*'
port='(:[0-9]{1,5})?'
if printf '%s\n' "$url" | grep -Eqx "https://${host}${port}" \
   || printf '%s\n' "$url" | grep -Eqx "http://(localhost|127\.0\.0\.1|\[::1\])${port}"; then
  printf '%s\n' "$url"
else
  echo "HMU_SERVER must be an origin: https://host[:port] (http only on loopback); got: $url" >&2
  exit 1
fi
