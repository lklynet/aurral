FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS deps

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY relay/package.json ./relay/package.json

RUN npm install -g "$(node -p 'require("./package.json").packageManager')" && pnpm --version
RUN pnpm --filter aurral-relay install --frozen-lockfile --prod

FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5

WORKDIR /app

COPY --from=deps /app/package.json ./package.json
COPY --from=deps /app/relay/package.json ./relay/package.json
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/relay/node_modules ./relay/node_modules
COPY lib ./lib
COPY relay/src ./relay/src

USER node

ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

EXPOSE 8080

CMD ["node", "relay/src/server.ts"]
