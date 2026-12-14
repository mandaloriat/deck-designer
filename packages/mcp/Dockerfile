# deck-studio MCP server: deck-designer + Chromium + print-cards + git.
# Build from the repository root:  docker build -f packages/mcp/Dockerfile -t deck-studio-mcp .
#
# The Playwright image ships the Chromium build playwright-core 1.56.1 expects
# (chromium-1194) and the fonts and libraries it needs, so nothing is downloaded
# at render time.
FROM mcr.microsoft.com/playwright:v1.56.1-noble

RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system safe.directory '*' \
 && git config --system init.defaultBranch main

ARG PRINT_CARDS_REF=main
RUN python3 -m venv /opt/print-cards \
 && /opt/print-cards/bin/pip install --no-cache-dir "git+https://github.com/mandaloriat/print-cards.git@${PRINT_CARDS_REF}" \
 && ln -s /opt/print-cards/bin/print-cards /usr/local/bin/print-cards

ENV PNPM_HOME=/opt/pnpm PATH=/opt/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile && pnpm build

ENV NODE_ENV=production \
    DECK_WORKSPACE=/workspace \
    DECK_MCP_STATE=/state \
    HOME=/state/home \
    PORT=8787
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "/app/packages/mcp/dist/bin.js"]
