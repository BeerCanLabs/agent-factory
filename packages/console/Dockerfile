FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
RUN npm install
RUN npm run build -w @beercanlabs/factory-console

FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/console/package.json ./packages/console/package.json
RUN npm install --omit=dev -w @beercanlabs/factory-console && npm install -g tsx
COPY --from=builder /app/packages/console/dist ./packages/console/dist
COPY packages/console/server.ts ./packages/console/server.ts
COPY packages/console/src/lens/return-to.ts ./packages/console/src/lens/return-to.ts
COPY packages/console/src/bff.ts ./packages/console/src/bff.ts
COPY packages/console/src/setup/setup-page.ts ./packages/console/src/setup/setup-page.ts
COPY packages/console/src/setup/provider-guide.ts ./packages/console/src/setup/provider-guide.ts
# TSK-523: the setup page imports the Portal tokens; the module has no imports, so its built file and manifest suffice.
COPY --from=builder /app/packages/contract/package.json ./node_modules/@beercanlabs/factory-contract/package.json
COPY --from=builder /app/packages/contract/dist/portal-style.js ./node_modules/@beercanlabs/factory-contract/dist/portal-style.js

WORKDIR /app/packages/console
ENV PORT=3000
ENV NODE_ENV=production
EXPOSE 3000

CMD ["tsx", "server.ts"]
