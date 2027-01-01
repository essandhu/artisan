# The image that agents and checks run in: Node, git, pnpm, the Claude Agent SDK, and poppler,
# which the SDK needs to open a PDF of more than ten pages.
# `pnpm agent:image` builds it. It holds no keys.
FROM node:22-bookworm

RUN apt-get update \
  && apt-get install --yes --no-install-recommends poppler-utils \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/artisan-agent
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund && npm install --global --no-audit --no-fund pnpm@12.31.0

WORKDIR /workspace
