# Elyde sandbox image: one container per user.
# Build:  docker build -t elyde-sandbox server/sandbox
# (or double-click build-sandbox.bat at the project root)
#
# Contains: Node 22, Git, Python 3, Foundry (forge, cast, anvil, chisel) for
# Elysium, and the coding agents (OpenCode, Claude Code, Codex, Gemini CLI, Grok Build).

FROM node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    FOUNDRY_DIR=/opt/foundry

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config libssl-dev \
      git curl ca-certificates jq unzip zip less nano vim-tiny \
      python3 python3-pip python3-venv \
  && rm -rf /var/lib/apt/lists/*

# Foundry, installed outside the user home so it survives volume resets
RUN curl -fsSL https://foundry.paradigm.xyz | bash \
  && /opt/foundry/bin/foundryup \
  && /opt/foundry/bin/forge --version

ENV PATH=/opt/foundry/bin:$PATH

# Coding agents (each user signs in with their own provider account)
RUN npm install -g opencode-ai @anthropic-ai/claude-code @openai/codex @google/gemini-cli @xai-official/grok \
  && npm cache clean --force

# Non-root user. The "node" user from the base image already has uid 1000: rename it.
RUN usermod -l dev -d /home/dev -m node && groupmod -n dev node \
  && mkdir -p /home/dev/workspace /home/dev/.foundry/keystores \
  && chown -R dev:dev /home/dev

COPY --chown=dev:dev bashrc /home/dev/.bashrc
COPY --chown=dev:dev bashrc /etc/skel/.bashrc

USER dev
WORKDIR /home/dev/workspace
ENV HOME=/home/dev \
    NPM_CONFIG_PREFIX=/home/dev/.npm-global \
    PATH=/home/dev/.npm-global/bin:/home/dev/.local/bin:/opt/foundry/bin:$PATH

CMD ["sleep", "infinity"]
