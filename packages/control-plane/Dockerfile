FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
RUN npm ci --no-audit --no-fund
RUN npm run build -w @beercanlabs/factory-contract \
  -w @beercanlabs/factory-auth \
  -w @beercanlabs/factory-secrets-bind \
  -w @beercanlabs/factory-hydrate \
  -w @beercanlabs/factory-ledger \
  -w @beercanlabs/factory-budget \
  -w @beercanlabs/factory-bouncer \
  -w @beercanlabs/factory-keymaster \
  -w @beercanlabs/factory-telemetry \
  -w @beercanlabs/factory-inspector \
  -w @beercanlabs/factory-timekeeper \
  -w @beercanlabs/factory-registrar \
  -w @beercanlabs/factory-property-manager \
  -w @beercanlabs/factory-executive \
  -w @beercanlabs/factory-gatekeeper \
  -w @beercanlabs/factory-control-plane

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
RUN apk add --no-cache aws-cli
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contract/package.json ./packages/contract/package.json
COPY packages/auth/package.json ./packages/auth/package.json
COPY packages/secrets-bind/package.json ./packages/secrets-bind/package.json
COPY packages/hydrate/package.json ./packages/hydrate/package.json
COPY packages/keymaster/package.json ./packages/keymaster/package.json
COPY packages/ledger/package.json ./packages/ledger/package.json
COPY packages/budget/package.json ./packages/budget/package.json
COPY packages/bouncer/package.json ./packages/bouncer/package.json
COPY packages/telemetry/package.json ./packages/telemetry/package.json
COPY packages/inspector/package.json ./packages/inspector/package.json
COPY packages/timekeeper/package.json ./packages/timekeeper/package.json
COPY packages/registrar/package.json ./packages/registrar/package.json
COPY packages/property-manager/package.json ./packages/property-manager/package.json
COPY packages/executive/package.json ./packages/executive/package.json
COPY packages/gatekeeper/package.json ./packages/gatekeeper/package.json
COPY packages/control-plane/package.json ./packages/control-plane/package.json
RUN npm ci --no-audit --no-fund --omit=dev -w @beercanlabs/factory-control-plane
COPY --from=builder /app/packages/contract/dist ./packages/contract/dist
COPY --from=builder /app/packages/auth/dist ./packages/auth/dist
COPY --from=builder /app/packages/secrets-bind/dist ./packages/secrets-bind/dist
COPY --from=builder /app/packages/hydrate/dist ./packages/hydrate/dist
COPY --from=builder /app/packages/keymaster/dist ./packages/keymaster/dist
COPY --from=builder /app/packages/ledger/dist ./packages/ledger/dist
COPY --from=builder /app/packages/budget/dist ./packages/budget/dist
COPY --from=builder /app/packages/bouncer/dist ./packages/bouncer/dist
COPY --from=builder /app/packages/telemetry/dist ./packages/telemetry/dist
COPY --from=builder /app/packages/inspector/dist ./packages/inspector/dist
COPY --from=builder /app/packages/timekeeper/dist ./packages/timekeeper/dist
COPY --from=builder /app/packages/registrar/dist ./packages/registrar/dist
COPY --from=builder /app/packages/property-manager/dist ./packages/property-manager/dist
COPY --from=builder /app/packages/executive/dist ./packages/executive/dist
COPY --from=builder /app/packages/gatekeeper/dist ./packages/gatekeeper/dist
COPY --from=builder /app/packages/control-plane/dist ./packages/control-plane/dist
COPY agents ./agents
COPY connectors ./connectors
# E7-S4 (#1215): the docs the lookup reads (an allow-list in docs-lookup.ts).
COPY docs ./docs
# S6: out-of-band lockout recovery runs as a one-off task of this image (scripts/factory-recover.mjs, #421).
COPY scripts/factory-recover.mjs ./scripts/factory-recover.mjs
RUN mkdir -p /data/mind && chown -R node:node /data
ENV PORT=8088
ENV AGENTS_ROOT=/app/agents
ENV FACTORY_CONNECTORS_ROOT=/app/connectors
EXPOSE 8088
USER node
CMD ["node", "packages/control-plane/dist/index.js"]
