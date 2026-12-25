FROM node:22-bookworm-slim AS workspace-deps
WORKDIR /opt/claude-workspace
COPY package.json package-lock.json ./
ARG DEBIAN_MIRROR=
RUN if [ -n "$DEBIAN_MIRROR" ]; then sed -Ei "s|https?://deb.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; fi \
    && printf 'Acquire::Retries "2";\nAcquire::http::Timeout "20";\nAPT::Update::Error-Mode "any";\n' > /etc/apt/apt.conf.d/80-network \
    && apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && npm ci --omit=dev --foreground-scripts \
    && rm -rf /var/lib/apt/lists/*

FROM node:22-bookworm-slim AS workspace
WORKDIR /opt/claude-workspace
ARG DEBIAN_MIRROR=
RUN if [ -n "$DEBIAN_MIRROR" ]; then sed -Ei "s|https?://deb.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; fi \
    && printf 'Acquire::Retries "2";\nAcquire::http::Timeout "20";\nAPT::Update::Error-Mode "any";\n' > /etc/apt/apt.conf.d/80-network \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git tmux iproute2 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=workspace-deps /opt/claude-workspace/node_modules ./node_modules
COPY package.json ./
ARG CLAUDE_CODE_VERSION=2.1.316
RUN npm install --global --foreground-scripts --allow-scripts=@anthropic-ai/claude-code "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"
COPY backend/ ./backend/
# Only the path and version checks of the exchange folder, shared with the sync service.
COPY nas-sync/exchange.mjs nas-sync/errors.mjs ./nas-sync/
COPY public/ ./public/
COPY deploy/ ./deploy/
COPY deploy/tmux.conf ./backend/tmux.conf
RUN install -o node -g node -d /workspace /workspace/exchange /workspace/inbox /home/node/.claude /home/node/.claude-web /run/claude-web /run/claude-egress \
    && chown -R node:node /opt/claude-workspace
ENV HOME=/home/node \
    CLAUDE_CONFIG_DIR=/home/node/.claude \
    WEB_STATE_DIR=/home/node/.claude-web \
    WEB_SOCKET=/run/claude-web/http.sock \
    EGRESS_SOCKET=/run/claude-egress/proxy.sock \
    HTTP_PROXY=http://127.0.0.1:18080 \
    HTTPS_PROXY=http://127.0.0.1:18080 \
    ALL_PROXY=http://127.0.0.1:18080 \
    http_proxy=http://127.0.0.1:18080 \
    https_proxy=http://127.0.0.1:18080 \
    all_proxy=http://127.0.0.1:18080 \
    NO_PROXY=localhost,127.0.0.1,::1 \
    no_proxy=localhost,127.0.0.1,::1 \
    WEB_NETWORK=proxy
USER node
WORKDIR /workspace
ENTRYPOINT ["node", "/opt/claude-workspace/deploy/with-proxy.mjs"]

FROM node:22-bookworm-slim AS gateway
WORKDIR /opt/claude-workspace
COPY deploy/gateway.mjs ./gateway.mjs
# Docker gives a new volume the ownership of the image folder it is first mounted on.
RUN install -o node -g node -m 0700 -d /run/nas-sync
USER node
EXPOSE 8080
CMD ["node", "/opt/claude-workspace/gateway.mjs"]
