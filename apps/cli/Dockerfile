FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0

RUN apk add --no-cache git openssh-client \
    && npm install --global pnpm@9.15.0 @openai/codex@0.166.0

WORKDIR /app
COPY . .
RUN --mount=type=cache,id=tw-worker-pnpm,target=/pnpm/store \
    pnpm install --store-dir=/pnpm/store --frozen-lockfile \
    && mkdir -p /home/node/.codex /home/node/.task-weaver \
    && chown -R node:node /home/node

USER node
WORKDIR /app/apps/cli
ENTRYPOINT ["node", "--import", "/app/node_modules/tsx/dist/loader.mjs", "src/index.ts", "worker", "start"]
