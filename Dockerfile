FROM node:22-bookworm-slim AS workspace-deps
WORKDIR /opt/claude-workspace
COPY package.json package-lock.json ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && npm ci --omit=dev --foreground-scripts \
    && rm -rf /var/lib/apt/lists/*

FROM node:22-bookworm-slim AS workspace
WORKDIR /opt/claude-workspace
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git tmux iproute2 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=workspace-deps /opt/claude-workspace/node_modules ./node_modules
COPY package.json ./
ARG CLAUDE_CODE_VERSION=2.1.316
RUN npm install --global --foreground-scripts --allow-scripts=@anthropic-ai/claude-code "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"
COPY backend/ ./backend/
COPY public/ ./public/
COPY deploy/ ./deploy/
COPY deploy/tmux.conf ./backend/tmux.conf
RUN install -o node -g node -d /workspace /home/node/.claude /home/node/.claude-web /run/claude-web /run/claude-egress \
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
USER node
EXPOSE 8080
CMD ["node", "/opt/claude-workspace/gateway.mjs"]
