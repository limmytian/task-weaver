FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS patched-node

FROM node:24.21.0-alpine3.23@sha256:9ec4a2e289874ed0d722e1772ec2de45d2801541db8612f3638b26f128c69ac2 AS installer
# Preserve the reviewed Alpine package baseline while updating the Node runtime.
COPY --from=patched-node /usr/local/bin/node /usr/local/bin/node
COPY --from=patched-node /usr/local/include/node /usr/local/include/node
COPY THIRD_PARTY_LICENSES/Node-24.24.0-LICENSE.txt /usr/local/LICENSE
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /app
ENV npm_config_store_dir=/pnpm/store
COPY . .
RUN --mount=type=cache,id=tw-public-pnpm,target=/pnpm/store,sharing=locked \
    pnpm install --store-dir=/pnpm/store --frozen-lockfile
ENV NEXT_TELEMETRY_DISABLED=1
RUN --mount=type=cache,id=tw-public-pnpm,target=/pnpm/store,sharing=locked \
    mkdir -p apps/web/public && pnpm release:licenses && pnpm --filter @task-weaver/web build

# Production runner
FROM node:24.21.0-alpine3.23@sha256:9ec4a2e289874ed0d722e1772ec2de45d2801541db8612f3638b26f128c69ac2 AS runtime-base
# Preserve the reviewed Alpine package baseline while updating the Node runtime.
COPY --from=patched-node /usr/local/bin/node /usr/local/bin/node
COPY --from=patched-node /usr/local/include/node /usr/local/include/node
COPY THIRD_PARTY_LICENSES/Node-24.24.0-LICENSE.txt /usr/local/LICENSE
USER root
# Retain trust roots, then remove the OS package manager and its unused libraries.
RUN apk add --no-cache ca-certificates-bundle busybox=1.37.0-r34 busybox-binsh=1.37.0-r34 musl=1.2.5-r24 musl-utils=1.2.5-r24 && apk del apk-tools
# Runtime does not install packages. Remove unused package managers and their dependencies.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v1.22.22 \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/pnpm /usr/local/bin/pnpx

# Copy only the cleaned filesystem, not historical layers containing removed tools.
FROM scratch AS runner
COPY --from=runtime-base / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENTRYPOINT ["docker-entrypoint.sh"]
WORKDIR /app
ARG TW_BUILD_COMMIT
ENV TW_BUILD_COMMIT=$TW_BUILD_COMMIT
ENV NODE_ENV=production

COPY --from=installer /app/apps/web/.next/standalone ./
COPY --from=installer /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=installer /app/apps/web/public ./apps/web/public
COPY --from=installer /app/LICENSE /app/NOTICE /app/THIRD_PARTY_NOTICES.md ./
COPY --from=installer /app/THIRD_PARTY_LICENSES ./THIRD_PARTY_LICENSES
COPY --from=installer /app/release-artifacts ./release-artifacts
COPY --from=installer /app/.release/binary-notice-baseline.json ./release-artifacts/binary-notice-baseline.json
RUN mkdir -p /app/attachment-data && chown node:node /app/attachment-data
USER node
EXPOSE 3000
ENV PORT=3000 HOSTNAME="0.0.0.0"
CMD ["node", "apps/web/server.js"]
