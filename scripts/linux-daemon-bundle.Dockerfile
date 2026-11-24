ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS builder

ARG BUNDLE_TARGET=linux-arm64

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY package.json /build/package.json

RUN npm install --omit=dev --no-audit --no-fund \
  && find /build/node_modules/node-pty -name spawn-helper -type f -exec chmod 0755 {} + \
  && node -e 'Promise.all([import("better-sqlite3"), import("node-pty")]).then(([{ default: Database }, pty]) => { const db = new Database(":memory:"); db.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);"); const row = db.prepare("SELECT x FROM t").get(); db.close(); if (row.x !== 1 || typeof pty.spawn !== "function") throw new Error("Native addon check failed"); console.log("Native addons verified on", process.platform, process.arch, process.version); })'

RUN mkdir -p /stage/kairo-daemon/bin /stage/kairo-daemon/app /out \
  && cp -L "$(command -v node)" /stage/kairo-daemon/bin/node \
  && chmod 0755 /stage/kairo-daemon/bin/node

COPY bin/kairo-daemon /stage/kairo-daemon/bin/kairo-daemon
RUN chmod 0755 /stage/kairo-daemon/bin/kairo-daemon

COPY app/ /stage/kairo-daemon/app/
RUN cp -a /build/node_modules /stage/kairo-daemon/node_modules

COPY manifest-input.json finalize-manifest.cjs /build/
RUN node /build/finalize-manifest.cjs \
  && tar -C /stage -czf "/out/kairo-daemon-${BUNDLE_TARGET}.tar.gz" kairo-daemon

FROM scratch AS artifact
COPY --from=builder /out/ /
