FROM node:22-bookworm-slim
ARG DEBIAN_MIRROR=
RUN if [ -n "$DEBIAN_MIRROR" ]; then sed -Ei "s|https?://deb.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources; fi \
    && printf 'Acquire::Retries "2";\nAcquire::http::Timeout "20";\nAPT::Update::Error-Mode "any";\n' > /etc/apt/apt.conf.d/80-network \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates iproute2 iptables python3 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/claude-nas-sync
COPY nas-sync/ ./
COPY deploy/nas-start.py deploy/nas_config.py ./
RUN install -o 1000 -g 1000 -m 0700 -d /state /run/nas-sync/1 /run/nas-sync/2 /run/nas-sync/3 \
    && install -o 1000 -g 1000 -m 0755 -d /exchange/1 /exchange/2 /exchange/3 /library/1 /library/2 /library/3 /inbox/1 /inbox/2 /inbox/3
ENTRYPOINT ["python3", "-u", "/opt/claude-nas-sync/nas-start.py"]
