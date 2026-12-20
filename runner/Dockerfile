# The background agent (agentic-filesystem-runner:local; compose profile agent, off by default).
# Claude Code from Anthropic's signed apt repository at an exact version (the key's fingerprint is checked),
# the afs CLI, this repo's skills and guard hook, and the runner. No Docker socket, read-only rootfs,
# uid 1000; the volumes are mounted read-only; data/runner is its only writable folder.
# The other agent tools (docs/agent.md, "Choosing the background agent") are installed only when AGENT_CLIS
# names them (AFS_RUNNER_AGENT_CLIS in .env), from npm at exact versions: codex, opencode, gemini-cli. Each adds
# 150-350 MB, so the default image has Claude Code only; one image holds every tool you list.
FROM node:24-bookworm-slim
ARG CLAUDE_CODE_VERSION=2.1.323
ARG CLAUDE_KEY_FPR=31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE
ARG AGENT_CLIS="claude-code"
ARG CODEX_VERSION=0.130.0
ARG OPENCODE_VERSION=1.18.3
ARG GEMINI_CLI_VERSION=0.42.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg python3 tini \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://downloads.claude.ai/keys/claude-code.asc -o /etc/apt/keyrings/claude-code.asc \
 && test "$(gpg --show-keys --with-colons /etc/apt/keyrings/claude-code.asc | awk -F: '/^fpr:/ {print $10; exit}')" = "$CLAUDE_KEY_FPR" \
 && echo "deb [signed-by=/etc/apt/keyrings/claude-code.asc] https://downloads.claude.ai/claude-code/apt/stable stable main" > /etc/apt/sources.list.d/claude-code.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends "claude-code=${CLAUDE_CODE_VERSION}*" \
 && apt-get purge -y curl gnupg && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* \
 && claude --version
# The other agent tools, pinned. ripgrep from Debian for OpenCode's and Gemini CLI's search tools (so neither
# downloads one at run time). npm verifies each package against the registry's integrity hash.
RUN set -eu; pkgs=""; rg=""; \
    for c in $(echo "$AGENT_CLIS" | tr ',' ' '); do \
      case "$c" in \
        claude-code) ;; \
        codex) pkgs="$pkgs @openai/codex@${CODEX_VERSION}" ;; \
        opencode) pkgs="$pkgs opencode-ai@${OPENCODE_VERSION}"; rg=1 ;; \
        gemini|gemini-cli) pkgs="$pkgs @google/gemini-cli@${GEMINI_CLI_VERSION}"; rg=1 ;; \
        *) echo "AGENT_CLIS: unknown agent tool '$c' (claude-code, codex, opencode, gemini-cli)" >&2; exit 1 ;; \
      esac; \
    done; \
    if [ -n "$rg" ]; then apt-get update && apt-get install -y --no-install-recommends ripgrep && rm -rf /var/lib/apt/lists/*; fi; \
    if [ -n "$pkgs" ]; then \
      npm install -g --no-fund --no-audit --no-update-notifier $pkgs && npm cache clean --force && rm -rf /root/.npm; \
      for c in $(echo "$AGENT_CLIS" | tr ',' ' '); do \
        case "$c" in codex) codex --version ;; opencode) HOME=/tmp opencode --version ;; gemini|gemini-cli) HOME=/tmp gemini --version ;; esac; \
      done; \
    fi
ENV DISABLE_UPDATES=1 DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    AFS_REPO=/app HOME=/tmp AFS_CACHE_DIR=/tmp/afs-cache AFS_CLAUDE_ROLE=runner
WORKDIR /app
COPY CLAUDE.md AGENTS.md ./
COPY .claude/settings.json ./.claude/settings.json
COPY .claude/hooks/afs-guard.py ./.claude/hooks/afs-guard.py
COPY .claude/skills ./.claude/skills
COPY manifests ./manifests
COPY cli ./cli
COPY runner/bin ./runner/bin
COPY runner/lib ./runner/lib
COPY runner/agents ./runner/agents
COPY runner/prompt ./runner/prompt
COPY runner/settings ./runner/settings
COPY worker/afs_worker/protect.py ./worker/afs_worker/protect.py
# Codex runs only hooks a person reviewed, or managed ones: the guard hook goes in as a managed hook, with the
# forbidden commands and the pinned features, in /etc/codex/requirements.toml (root-owned; the rootfs is read-only).
RUN chmod 0755 /app/.claude/hooks/afs-guard.py; \
    case " $(echo "$AGENT_CLIS" | tr ',' ' ') " in *" codex "*) \
      install -d -m 0755 /etc/codex && node /app/runner/lib/providers/codex.js --requirements /app > /etc/codex/requirements.toml \
      && chmod 0644 /etc/codex/requirements.toml && grep -q 'afs-guard.py --role runner' /etc/codex/requirements.toml ;; esac
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/runner/bin/afs-runner"]
