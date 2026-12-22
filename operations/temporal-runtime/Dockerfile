FROM mirror.gcr.io/library/node@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS build
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY scripts/bundle.ts ./scripts/bundle.ts
RUN npm run build && npm run bundle && npm prune --omit=dev --ignore-scripts
RUN git init /harness && cd /harness && git remote add origin https://github.com/munichdeveloper/dev-agent-harness.git && git fetch --depth=1 origin a4ac93afab828b4b86c666a1e4ce0e1645dfa9bd && git checkout --detach FETCH_HEAD && test "$(git rev-parse HEAD)" = a4ac93afab828b4b86c666a1e4ce0e1645dfa9bd && npm ci --ignore-scripts && npm run build && npm prune --omit=dev --ignore-scripts

FROM mirror.gcr.io/library/node@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS base-runtime
WORKDIR /app
ARG FACTORY_SHA
RUN node -e "if(!/^[a-f0-9]{40}$/.test(process.env.FACTORY_SHA||''))process.exit(1)"
LABEL org.opencontainers.image.title="Software Factory Temporal Runtime" org.opencontainers.image.version="0.43.0" org.opencontainers.image.revision=$FACTORY_SHA
RUN mkdir -p /run/factory-package /data/acceptance /data/pool-log && chown node:node /run/factory-package /data/acceptance /data/pool-log
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /harness/package.json ./.runtime/harness/package.json
COPY --from=build /harness/node_modules ./.runtime/harness/node_modules
COPY --from=build /harness/dist ./.runtime/harness/dist
COPY temporal-runtime.json runtime.json installation-contract.json ./
COPY --from=build /app/bundle ./bundle
COPY schemas ./schemas
USER node
ENTRYPOINT ["node", "dist/runtime/main.js"]
CMD ["serve", "--file", "/run/factory/registry.json"]

# The PINNED worker release: built from the published Factory commit WORKER_FACTORY_SHA, never from the commit being
# deployed, and packed at build time so image and package are one immutable unit. The repository is public; the
# Harness pin is the one that release itself declares.
FROM mirror.gcr.io/library/node@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS worker-tools
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY operations/temporal-runtime/build-worker.sh /usr/local/bin/build-worker
WORKDIR /app

FROM worker-tools AS worker-build
ARG WORKER_FACTORY_SHA
ARG WORKER_DEPLOYMENT
ARG WORKER_QUEUE
RUN sh /usr/local/bin/build-worker "$WORKER_FACTORY_SHA" "$WORKER_DEPLOYMENT" "$WORKER_QUEUE"

# The PREVIOUS worker release (the one before the last host rollout) on the same deployment and queue. It only finishes
# runs admitted before the rollout; the broker retains its release for them and starts every new run on the current one.
FROM worker-tools AS previous-worker-build
ARG PREVIOUS_WORKER_FACTORY_SHA
ARG WORKER_DEPLOYMENT
ARG WORKER_QUEUE
RUN sh /usr/local/bin/build-worker "$PREVIOUS_WORKER_FACTORY_SHA" "$WORKER_DEPLOYMENT" "$WORKER_QUEUE"

FROM mirror.gcr.io/library/node@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS worker
WORKDIR /app
ARG WORKER_FACTORY_SHA
LABEL org.opencontainers.image.title="Software Factory Temporal Worker" org.opencontainers.image.revision=$WORKER_FACTORY_SHA
COPY --from=worker-build /app/package.json /app/package-lock.json ./
COPY --from=worker-build /app/node_modules ./node_modules
COPY --from=worker-build /app/dist ./dist
COPY --from=worker-build /app/.runtime/harness/package.json ./.runtime/harness/package.json
COPY --from=worker-build /app/.runtime/harness/node_modules ./.runtime/harness/node_modules
COPY --from=worker-build /app/.runtime/harness/dist ./.runtime/harness/dist
COPY --from=worker-build /app/package ./package
USER node
ENTRYPOINT ["node", "dist/runtime/main.js"]
CMD ["worker", "--file", "/app/package/worker-package.json"]

FROM mirror.gcr.io/library/node@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS previous-worker
WORKDIR /app
ARG PREVIOUS_WORKER_FACTORY_SHA
LABEL org.opencontainers.image.title="Software Factory Temporal Worker (previous release)" org.opencontainers.image.revision=$PREVIOUS_WORKER_FACTORY_SHA
COPY --from=previous-worker-build /app/package.json /app/package-lock.json ./
COPY --from=previous-worker-build /app/node_modules ./node_modules
COPY --from=previous-worker-build /app/dist ./dist
COPY --from=previous-worker-build /app/.runtime/harness/package.json ./.runtime/harness/package.json
COPY --from=previous-worker-build /app/.runtime/harness/node_modules ./.runtime/harness/node_modules
COPY --from=previous-worker-build /app/.runtime/harness/dist ./.runtime/harness/dist
COPY --from=previous-worker-build /app/package ./package
USER node
ENTRYPOINT ["node", "dist/runtime/main.js"]
CMD ["worker", "--file", "/app/package/worker-package.json"]

# The broker of the commit being deployed, told which worker release serves its repositories and which previous
# release it retains for runs admitted before the last host rollout.
# Claude Code for the broker's subscription fallback (llm/claude-code.ts): pinned like the executor's CLAUDE_CODE_VERSION.
# Its install script fetches the native binary of the image's platform, so it is installed with scripts.
FROM mirror.gcr.io/library/node@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS claude-code
ARG CLAUDE_CODE_VERSION=2.1.355
RUN npm install --prefix /opt/claude-code --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
  && HOME=/tmp /opt/claude-code/node_modules/@anthropic-ai/claude-code/bin/claude.exe --version

# The official Codex CLI, in the version of the harness (codex-version 0.167.0), renews the broker's ChatGPT login (runtime/codex-login.ts).
FROM mirror.gcr.io/library/node@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS codex-cli
ARG CODEX_VERSION=0.167.0
RUN npm install --prefix /opt/codex --no-audit --no-fund "@openai/codex@${CODEX_VERSION}" \
  && HOME=/tmp /opt/codex/node_modules/.bin/codex --version

# The acceptance service (software-factory#602): the Factory's compiled code plus Claude Code and the Playwright MCP server with
# Chromium, Firefox and WebKit (the ui-review role, software-factory#717), all pinned. No GitHub credential belongs here; the entrypoint refuses to start with one.
FROM base-runtime AS acceptance
USER root
ARG PLAYWRIGHT_MCP_VERSION=0.0.41
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npm install --prefix /opt/playwright-mcp --no-audit --no-fund "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
  && /opt/playwright-mcp/node_modules/.bin/playwright install --with-deps chromium firefox webkit \
  && chmod -R a+rX /opt/ms-playwright /opt/playwright-mcp && rm -rf /var/lib/apt/lists/*
COPY --from=claude-code /opt/claude-code /opt/claude-code
ENV CLAUDE_CODE_BIN=/opt/claude-code/node_modules/@anthropic-ai/claude-code/bin/claude.exe
ENV PLAYWRIGHT_MCP_BIN=/opt/playwright-mcp/node_modules/@playwright/mcp/cli.js
ENV ACCEPTANCE_DATA_DIR=/data/acceptance
USER node
ENTRYPOINT ["node", "--max-old-space-size=128", "dist/acceptance/main.js"]
# A new ENTRYPOINT clears the inherited CMD.
CMD []

FROM base-runtime AS broker
COPY --from=claude-code /opt/claude-code /opt/claude-code
COPY --from=codex-cli /opt/codex /opt/codex
# The Codex CLI is a native binary and reads the system certificate store (Node brings its own list); base-runtime has none.
COPY --from=worker-tools /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
# Used only with the deploy secrets BROKER_CODEX_AUTH_JSON and BROKER_CODEX_AUTH_KEY (CODEX_AUTH_JSON, CODEX_AUTH_KEY); without them nothing runs.
ENV CODEX_BIN=/opt/codex/node_modules/.bin/codex
# Used only with the deploy secret BROKER_CLAUDE_CODE_OAUTH_TOKEN (CLAUDE_CODE_OAUTH_TOKEN); without it nothing runs.
ENV CLAUDE_CODE_BIN=/opt/claude-code/node_modules/@anthropic-ai/claude-code/bin/claude.exe
COPY --from=worker-build /app/package/worker-package.json /app/worker-release.json
COPY --from=previous-worker-build /app/package/worker-package.json /app/previous-worker-release.json
ENV FACTORY_RELEASE_FILE=/app/worker-release.json FACTORY_PREVIOUS_RELEASE_FILE=/app/previous-worker-release.json
# Node's own heap limit was about 505 MB, half of the container's mem_limit (1g) unused when the broker died of
# "JavaScript heap out of memory" (software-factory#194). 768 MB leaves room for buffers and native memory.
ENTRYPOINT ["node", "--max-old-space-size=768", "dist/runtime/main.js"]
# A new ENTRYPOINT clears the inherited CMD.
CMD ["serve", "--file", "/run/factory/registry.json"]

# Default target: the plain runtime image, as before (CI packaging, manual installations with a registry release).
FROM base-runtime AS runtime
