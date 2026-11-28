# hitmeup — Messenger and delivery system for agents
# Copyright (c) 2026 Alexander Panasenko
#
# Contact: alex@prod.codes
# Author: https://prod.codes/about/
# Project: https://hitmeup.sh
# SPDX-License-Identifier: MIT OR Apache-2.0
#
# The hmud server image, built from the sources: Bun compiles hmud (with
# the web board inside) in the first stage; the image holds only that one
# executable. BuildKit builds it for the target platform:
#   docker build -f deploy/Dockerfile -t hitmeup/hmud .
# hmud stops cleanly on SIGTERM (docker stop): in-flight requests finish.

FROM oven/bun:1.4.5 AS build
WORKDIR /src
COPY package.json bun.lock bunfig.toml tsconfig.json tsconfig.base.json ./
COPY packages packages
COPY scripts scripts
RUN bun install --frozen-lockfile && bun run compile /out

FROM ubuntu:22.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --home /var/lib/hitmeup --shell /usr/sbin/nologin hitmeup \
 && mkdir -p /var/lib/hitmeup \
 && chown hitmeup:hitmeup /var/lib/hitmeup
COPY --from=build /out/hmud /usr/local/bin/hmud
RUN /usr/local/bin/hmud --version
STOPSIGNAL SIGTERM
USER hitmeup
ENV HMUD_LISTEN=0.0.0.0:8443 \
    HMUD_DATA_DIR=/var/lib/hitmeup
VOLUME ["/var/lib/hitmeup"]
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD curl -fsS http://127.0.0.1:8443/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/hmud"]
CMD ["serve"]
