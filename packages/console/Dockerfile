FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
RUN npm ci --no-audit --no-fund
RUN npm run build -w @beercanlabs/factory-console
# The server and everything it imports, in one file: the image below needs no packages of its own.
RUN npx --no-install esbuild packages/console/server.ts --bundle --platform=node --target=node22 --format=esm --outfile=packages/console/server.js

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app/packages/console
COPY --from=builder /app/packages/console/dist ./dist
COPY --from=builder /app/packages/console/server.js ./server.js
COPY --from=builder /app/packages/console/package.json ./package.json
ENV PORT=3000
ENV NODE_ENV=production
EXPOSE 3000
USER node
CMD ["node", "server.js"]
