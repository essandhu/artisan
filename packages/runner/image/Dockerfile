# The image that agents and checks run in: Node, git, pnpm and the Claude Agent SDK.
# `pnpm agent:image` builds it. It holds no keys.
FROM node:22-bookworm

WORKDIR /opt/artisan-agent
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund && npm install --global --no-audit --no-fund pnpm@12.31.0

WORKDIR /workspace
