# Runs the whole test suite on Linux, for example from a Mac: npm run test:linux
FROM node:22-bookworm-slim
ARG DEBIAN_MIRROR=
RUN if [ -n "$DEBIAN_MIRROR" ]; then sed -Ei "s|https?://deb.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; fi \
    && printf 'Acquire::Retries "2";\nAcquire::http::Timeout "20";\nAPT::Update::Error-Mode "any";\n' > /etc/apt/apt.conf.d/80-network \
    && apt-get update && apt-get install -y --no-install-recommends python3 make g++ tmux openssl git && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
RUN chown node:node /repo
USER node
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --foreground-scripts
COPY --chown=node:node . .
CMD ["sh", "-c", "npm run check && npm run test:unit && npm run test:server && npm run test:history && npm run test:nas"]
