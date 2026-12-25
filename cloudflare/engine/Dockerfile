# Agent sandboxes run under Cloudflare's durable_object scheduling policy, which
# needs no base image from Cloudflare: the Worker starts the container and runs
# commands in it directly. Ubuntu and Node match the earlier Sandbox SDK 0.12 base.
ARG NODE_VERSION=24

FROM docker.io/library/node:${NODE_VERSION}-slim AS node-runtime

FROM docker.io/library/ubuntu:22.04
ARG DSH_VERSION=0.3.0-rc.4
ARG CODEX_VERSION=0.179.0
ARG FOUNDRY_VERSION=1.11.0
# GitHub CLI for read-only lookups; the SHA-256 values are the release's published checksums.
ARG GH_VERSION=2.108.0
ARG GH_SHA256_AMD64=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e
ARG GH_SHA256_ARM64=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02
# Go and Rust for targets written in them (tests and proofs of concept); SHA-256 values as published.
ARG GO_VERSION=1.27.5
ARG GO_SHA256_AMD64=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
ARG GO_SHA256_ARM64=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
ARG RUSTUP_VERSION=1.29.4
ARG RUSTUP_SHA256_AMD64=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13
ARG RUSTUP_SHA256_ARM64=62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125
ARG RUST_VERSION=1.100.1
ARG TARGETARCH
ENV DEBIAN_FRONTEND=noninteractive \
    PATH=/opt/harness/node_modules/.bin:$PATH \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    XDG_DATA_HOME=/workspace/home/.local/share

USER root
# The Ubuntu base has no CA certificates, so install them from the default
# sources (apt verifies package signatures) before switching apt to HTTPS.
RUN apt-get -o Acquire::Retries=3 update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && sed -i \
      -e 's|http://archive.ubuntu.com|https://archive.ubuntu.com|g' \
      -e 's|http://security.ubuntu.com|https://security.ubuntu.com|g' \
      /etc/apt/sources.list \
    && apt-get -o Acquire::Retries=3 update \
    && apt-get install -y --no-install-recommends \
      bash build-essential ca-certificates curl file git jq libudev-dev libusb-1.0-0-dev \
      pkg-config poppler-utils procps python3 python3-pip python3-venv ripgrep sudo unzip util-linux vim-common \
      wget zip zstd \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && node --version && npm --version

RUN case "${TARGETARCH}" in \
      amd64|arm64) foundry_arch="${TARGETARCH}" ;; \
      *) echo "unsupported Foundry architecture: ${TARGETARCH}" >&2; exit 2 ;; \
    esac \
    && foundry_base="foundry_v${FOUNDRY_VERSION}_linux_${foundry_arch}" \
    && curl -fsSLO "https://github.com/foundry-rs/foundry/releases/download/v${FOUNDRY_VERSION}/${foundry_base}.tar.gz" \
    && curl -fsSLO "https://github.com/foundry-rs/foundry/releases/download/v${FOUNDRY_VERSION}/${foundry_base}.sha256" \
    && sha256sum --check "${foundry_base}.sha256" \
    && tar -xzf "${foundry_base}.tar.gz" -C /usr/local/bin \
    && rm "${foundry_base}.tar.gz" "${foundry_base}.sha256"
RUN case "${TARGETARCH}" in \
      amd64) gh_sha256="${GH_SHA256_AMD64}" ;; \
      arm64) gh_sha256="${GH_SHA256_ARM64}" ;; \
      *) echo "unsupported GitHub CLI architecture: ${TARGETARCH}" >&2; exit 2 ;; \
    esac \
    && gh_base="gh_${GH_VERSION}_linux_${TARGETARCH}" \
    && curl -fsSLO "https://github.com/cli/cli/releases/download/v${GH_VERSION}/${gh_base}.tar.gz" \
    && echo "${gh_sha256}  ${gh_base}.tar.gz" | sha256sum --check - \
    && tar -xzf "${gh_base}.tar.gz" \
    && install -m 0755 "${gh_base}/bin/gh" /usr/local/bin/gh \
    && rm -rf "${gh_base}" "${gh_base}.tar.gz" \
    && gh --version
RUN case "${TARGETARCH}" in \
      amd64) go_sha256="${GO_SHA256_AMD64}" ;; \
      arm64) go_sha256="${GO_SHA256_ARM64}" ;; \
      *) echo "unsupported Go architecture: ${TARGETARCH}" >&2; exit 2 ;; \
    esac \
    && go_archive="go${GO_VERSION}.linux-${TARGETARCH}.tar.gz" \
    && curl -fsSLO "https://go.dev/dl/${go_archive}" \
    && echo "${go_sha256}  ${go_archive}" | sha256sum --check - \
    && tar -xzf "${go_archive}" -C /usr/local \
    && rm "${go_archive}" \
    && /usr/local/go/bin/go version
# The agent owns the Rust toolchain folder, so a project's rust-toolchain file can add the version it pins.
RUN case "${TARGETARCH}" in \
      amd64) rust_triple=x86_64-unknown-linux-gnu; rustup_sha256="${RUSTUP_SHA256_AMD64}" ;; \
      arm64) rust_triple=aarch64-unknown-linux-gnu; rustup_sha256="${RUSTUP_SHA256_ARM64}" ;; \
      *) echo "unsupported Rust architecture: ${TARGETARCH}" >&2; exit 2 ;; \
    esac \
    && curl -fsSLo rustup-init "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${rust_triple}/rustup-init" \
    && echo "${rustup_sha256}  rustup-init" | sha256sum --check - \
    && chmod 0755 rustup-init \
    && RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo ./rustup-init -y --no-modify-path --profile minimal \
      --default-toolchain "${RUST_VERSION}" \
    && rm rustup-init \
    && chown -R 10001:10001 /usr/local/rustup \
    && RUSTUP_HOME=/usr/local/rustup /usr/local/cargo/bin/cargo --version
# Commands get the image's environment. Go and Cargo keep their caches in the agent's home.
ENV PATH=/usr/local/go/bin:/usr/local/cargo/bin:$PATH \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/workspace/home/.cargo \
    GOPATH=/workspace/home/go \
    GOCACHE=/workspace/home/.cache/go-build

COPY container/harness/package.json container/harness/package-lock.json /opt/harness/
COPY container/harness/patch-dsh-pi.mjs /opt/harness/
RUN test "$(node -p "require('/opt/harness/package.json').dependencies['@deepseek-ai/dsh']")" = "${DSH_VERSION}" \
    && test "$(node -p "require('/opt/harness/package.json').dependencies['@openai/codex']")" = "${CODEX_VERSION}" \
    && npm ci --ignore-scripts --prefix /opt/harness --no-audit --no-fund \
    && node /opt/harness/patch-dsh-pi.mjs /opt/harness \
    && npm rebuild --prefix /opt/harness \
      @deepseek-ai/dsh-subprocess-local koffi node-pty protobufjs \
    && cd /opt/harness \
    && node --input-type=module -e \
      "import('@deepseek-ai/dsh-app-boot').then(module => { if (typeof module.prepareProfilePatches !== 'function') process.exit(1) })" \
    && /opt/harness/node_modules/.bin/dsh --help >/dev/null

RUN useradd --uid 10001 --create-home --home-dir /workspace/home --shell /bin/bash ack3agent \
    && install -d -m 0700 -o 10001 -g 10001 /codex-home /workspace/home /workspace/source /workspace/results /workspace/accepted \
      /opt/dsh-home/profiles/native-worker \
    && printf '%s\n' \
      '{' \
      '  "name": "ack3-cloudflare-native-worker",' \
      '  "private": true,' \
      '  "dsh": {"profile": {"bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"], "patchReload": "startup"}}' \
      '}' > /opt/dsh-home/profiles/native-worker/package.json \
    && printf '%s\n' '# Provider configuration is supplied by the launch-fenced HOME patch.' \
      > /opt/dsh-home/profiles/native-worker/cordis.patch.yml \
    && ln -s /opt/harness/node_modules /opt/dsh-home/profiles/native-worker/node_modules \
    && chown -R 10001:10001 /opt/dsh-home \
    && cd /opt/dsh-home/profiles/native-worker \
    && setpriv --reuid=10001 --regid=10001 --init-groups \
      node --input-type=module -e "await import('@deepseek-ai/dsh-mcp-client')"

# Tools that follow XDG_DATA_HOME (for example Foundry's compiler cache) write to
# the unprivileged agent home. Foundry installs the Solidity compiler a project needs;
# Go and Cargo keep their module, build and registry caches there too.
RUN install -d -m 0755 -o 10001 -g 10001 /workspace/home/.local/share /workspace/home/.cargo /workspace/home/go \
      /workspace/home/.cache

COPY container/agent-runner.mjs /usr/local/bin/ack3-agent-runner
COPY container/output-files.mjs /usr/local/bin/output-files.mjs
COPY container/scratch-rules.mjs /usr/local/bin/scratch-rules.mjs
COPY container/scratch-evidence.mjs /usr/local/bin/scratch-evidence.mjs
# ack3-submit: the Worker's output checks (bundled from src/submission-check.ts) for agents and the runner.
COPY container/submission-check.bundle.mjs /usr/local/bin/submission-check.bundle.mjs
COPY container/submit-check.mjs /usr/local/bin/submit-check.mjs
COPY container/ack3-submit.mjs /usr/local/bin/ack3-submit
COPY container/agent-log-writer.mjs /usr/local/bin/agent-log-writer.mjs
COPY container/credential-json.mjs /usr/local/bin/credential-json.mjs
COPY container/claude-runner.mjs /usr/local/bin/claude-runner.mjs
COPY container/claude-accounts.mjs /usr/local/bin/claude-accounts.mjs
COPY container/claude-usage.mjs /usr/local/bin/claude-usage.mjs
COPY container/subscription-limits.mjs /usr/local/bin/subscription-limits.mjs
COPY container/codex-subscription.mjs /usr/local/bin/codex-subscription.mjs
COPY container/codex-usage.mjs /usr/local/bin/codex-usage.mjs
COPY container/dsh-usage.mjs /usr/local/bin/dsh-usage.mjs
COPY container/dsh-cost.mjs /usr/local/bin/dsh-cost.mjs
COPY container/native-search-evidence.mjs /usr/local/bin/native-search-evidence.mjs
# The runner's live record of this session's searches; ack3-submit reads it to check search citations.
COPY container/search-record.mjs /usr/local/bin/search-record.mjs
COPY container/reasoning-config.mjs /usr/local/bin/reasoning-config.mjs
COPY container/command-watch.mjs /usr/local/bin/command-watch.mjs
COPY container/stop-agent-processes.mjs /usr/local/bin/ack3-stop-agent-processes
COPY container/command-env.sh /usr/local/lib/ack3/command-env.sh
COPY container/install-codex-auth.sh /usr/local/bin/ack3-install-codex-auth
COPY container/prepare-source.sh /usr/local/bin/ack3-prepare-source
COPY container/prepare-workspace.mjs /usr/local/bin/ack3-prepare-workspace
COPY container/install-os-packages.py /usr/local/bin/ack3-install-os-packages
# ack3-read: text of PDF and Office documents for agents; source preparation also runs it once.
COPY container/doc-text.py /usr/local/bin/ack3-read
COPY container/reset-accepted.sh /usr/local/bin/ack3-reset-accepted
# ack3-time-left: a research task's soft time budget (researchTimeBudgetMinutes).
COPY container/time-left.mjs /usr/local/bin/ack3-time-left
# ack3-advise: a task's advisor (Claude, a chat-completions model or Codex), served by the root runner (advisor.mjs).
COPY container/advisor.mjs /usr/local/bin/advisor.mjs
COPY container/advisor-query.mjs /usr/local/bin/ack3-advisor-query.mjs
COPY container/ack3-advise.mjs /usr/local/bin/ack3-advise
# ack3-coverage: the steering judge's list of code files and how many accepted research documents name each.
COPY container/coverage-map.mjs /usr/local/bin/ack3-coverage
COPY container/mount-tests.mjs /usr/local/bin/ack3-mount-tests
COPY container/preflight.sh /usr/local/bin/ack3-preflight
COPY container/preflight.mjs /usr/local/lib/ack3/preflight.mjs
RUN mkdir -p /opt/ack3 \
    && chmod 0755 /usr/local/bin/ack3-* \
    && chmod 0644 /usr/local/lib/ack3/command-env.sh \
    && printf '%s\n' 'ack3agent ALL=(root) NOPASSWD: /usr/local/bin/ack3-install-os-packages' \
      > /etc/sudoers.d/ack3-agent-packages \
    && chmod 0440 /etc/sudoers.d/ack3-agent-packages \
    && printf '%s\n' '#!/bin/sh' 'exit 101' > /usr/sbin/policy-rc.d \
    && chmod 0755 /usr/sbin/policy-rc.d \
    && { uname -m; node --version; npm --version; forge --version; cast --version; anvil --version; gh --version | head -n 1; go version; CARGO_HOME=/usr/local/cargo cargo --version; rustc --version; xxd -v 2>&1; } \
      > /opt/ack3/TOOL_VERSIONS \
    && sha256sum \
      /opt/harness/package-lock.json \
      /opt/harness/patch-dsh-pi.mjs \
      /opt/ack3/TOOL_VERSIONS \
      /usr/local/bin/ack3-agent-runner \
      /usr/local/bin/output-files.mjs \
      /usr/local/bin/scratch-rules.mjs \
      /usr/local/bin/scratch-evidence.mjs \
      /usr/local/bin/submission-check.bundle.mjs \
      /usr/local/bin/submit-check.mjs \
      /usr/local/bin/ack3-submit \
      /usr/local/bin/ack3-mount-tests \
      /usr/local/bin/agent-log-writer.mjs \
      /usr/local/bin/credential-json.mjs \
      /usr/local/bin/claude-runner.mjs \
      /usr/local/bin/claude-accounts.mjs \
      /usr/local/bin/claude-usage.mjs \
      /usr/local/bin/subscription-limits.mjs \
      /usr/local/bin/codex-subscription.mjs \
      /usr/local/bin/dsh-usage.mjs \
      /usr/local/bin/dsh-cost.mjs \
      /usr/local/bin/native-search-evidence.mjs \
      /usr/local/bin/search-record.mjs \
      /usr/local/bin/reasoning-config.mjs \
      /usr/local/bin/command-watch.mjs \
      /usr/local/lib/ack3/command-env.sh \
      /usr/local/bin/codex-usage.mjs \
      /usr/local/bin/ack3-install-codex-auth \
      /usr/local/bin/ack3-reset-accepted \
      /usr/local/bin/ack3-stop-agent-processes \
      /usr/local/bin/ack3-preflight \
      /usr/local/bin/ack3-prepare-source \
      /usr/local/bin/ack3-prepare-workspace \
      /usr/local/bin/ack3-install-os-packages \
      /usr/local/bin/ack3-read \
      /usr/local/bin/ack3-time-left \
      /usr/local/bin/advisor.mjs \
      /usr/local/bin/ack3-advisor-query.mjs \
      /usr/local/bin/ack3-advise \
      /usr/local/bin/ack3-coverage \
      /usr/local/lib/ack3/preflight.mjs \
    | sha256sum | cut -d' ' -f1 > /opt/ack3/BUILD_FINGERPRINT \
    && grep -Eq '^[0-9a-f]{64}$' /opt/ack3/BUILD_FINGERPRINT

WORKDIR /workspace
# The Worker starts the container with this command and runs each task through exec.
CMD ["sleep", "infinity"]
