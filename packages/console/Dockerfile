FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
RUN npm ci --no-audit --no-fund
RUN npm run build -w @beercanlabs/factory-console
# The server and everything it imports, in one file: the image below needs no packages of its own.
RUN npx --no-install esbuild packages/console/server.ts --bundle --platform=node --target=node22 --format=esm --outfile=packages/console/server.js

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
WORKDIR /app/packages/console
COPY --from=builder /app/packages/console/dist ./dist
COPY --from=builder /app/packages/console/server.js ./server.js
COPY --from=builder /app/packages/console/package.json ./package.json
ENV PORT=3000
ENV NODE_ENV=production
EXPOSE 3000
USER node
CMD ["node", "server.js"]
