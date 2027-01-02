# RT10: the shared agent runtime with a workspace: git and common build tools, and a separate user who runs the code of the
# repositories an agent copies. What the agent itself runs is the same program as runtimes/agent-runtime/Dockerfile.
#   docker build -f runtimes/workspace/Dockerfile -t factory-workspace .     (from the repository root)
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
RUN npm ci --no-audit --no-fund
RUN npm run build -w @beercanlabs/factory-hydrate

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
RUN apk add --no-cache python3 py3-pip git bash coreutils findutils grep sed patch make cmake gcc g++ musl-dev linux-headers curl jq tar gzip xz unzip
WORKDIR /app
COPY --from=builder /app/packages/hydrate/package.json ./packages/hydrate/package.json
COPY --from=builder /app/packages/hydrate/dist ./packages/hydrate/dist
COPY runtimes/agent-runtime/runtime ./runtime
COPY runtimes/agent-runtime/memory ./memory
COPY runtimes/workspace/entry.sh runtimes/workspace/start.mjs runtimes/workspace/workspace.mjs runtimes/workspace/proxy.mjs runtimes/workspace/platform.mjs runtimes/workspace/files.mjs runtimes/workspace/as-builder.c /opt/factory/workspace/
# No file changes its user when it runs: every set-user-id and set-group-id bit is removed.
RUN addgroup -g 2000 builder && adduser -D -H -u 2000 -G builder builder \
 && find / -xdev -type f -perm /6000 -exec chmod a-s {} + \
 && cc -O2 -Wall -Wextra -Werror -o /opt/factory/workspace/as-builder /opt/factory/workspace/as-builder.c \
 && rm /opt/factory/workspace/as-builder.c \
 && chmod 755 /opt/factory/workspace/as-builder
ENV MEMORY_DIR=/tmp/mind SKILLS_DIR=/opt/factory/skills PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
# BR1: the one image that starts as root. as-builder keeps the right to change user and no other, and starts the agent as
# `node` and the workspace's commands as `builder`; neither can become root. Everything after --launch runs as `node`.
USER root
ENTRYPOINT ["/opt/factory/workspace/as-builder", "--launch", "/opt/factory/workspace/entry.sh"]
CMD ["node", "/opt/factory/workspace/start.mjs", "python3", "-m", "runtime"]
