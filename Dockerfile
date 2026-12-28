# syntax=docker/dockerfile:1

# Keep in sync with .nvmrc. Angular 22 requires Node 22.22.3 or newer.
ARG NODE_VERSION=22.23.3

# Build stage: install everything and compile shared, web, and server. The result
# is the same for every processor, so this runs once, on the builder's own: npm
# under emulation is slow and can hang.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-alpine AS build
WORKDIR /src

COPY package.json package-lock.json .npmrc ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
# better-sqlite3 13 has no install script: its N-API binaries for every
# platform (including linuxmusl amd64 and arm64) ship inside the package and
# are picked at load time. npm still runs node-gyp because binding.gyp exists,
# which fails without a toolchain, so skip scripts. The remaining install
# scripts belong to dev tools that also ship platform prebuilds.
RUN npm ci --no-audit --no-fund --ignore-scripts

COPY . .
RUN npm run build

# Runtime packages, for the processor the image is for (argon2 has a package per
# processor) but installed on the builder's own.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-alpine AS packages
ARG TARGETARCH
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
RUN case "$TARGETARCH" in amd64) cpu=x64 ;; *) cpu="$TARGETARCH" ;; esac \
  && npm ci --omit=dev --no-audit --no-fund --ignore-scripts --os=linux --cpu="$cpu" --libc=musl

# Runtime stage
FROM node:${NODE_VERSION}-alpine
# ffmpeg converts formats a browser cannot play (ALAC, WMA, and so on) to MP3.
# npm and yarn are only needed to build. Without them, their security holes are not here either.
RUN apk upgrade --no-cache \
  && apk add --no-cache su-exec tini ffmpeg \
  && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

ENV NODE_ENV=production \
    PORT=3001 \
    CONFIG_DIR=/app/config \
    PUID=1000 \
    PGID=1000

WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=packages /src/node_modules ./node_modules
COPY --from=build /src/shared/package.json ./shared/
COPY --from=build /src/shared/dist ./shared/dist
COPY --from=build /src/server/package.json ./server/
COPY --from=build /src/server/dist ./server/dist
COPY --from=build /src/server/drizzle ./server/drizzle
COPY --from=build /src/web/dist/web/browser ./web/dist/web/browser

# Fail the build (per architecture) if the SQLite binary cannot load.
RUN node -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()"
# Likewise if passwords cannot be hashed.
RUN node -e "require('@node-rs/argon2').hashSync('test')"
# Likewise if ffmpeg cannot encode the MP3 that transcoded streams use.
RUN ffmpeg -hide_banner -encoders | grep -q libmp3lame
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
# `docker exec -it offbeat offbeat reset-password <user>` (see the README).
COPY docker/offbeat.sh /usr/local/bin/offbeat
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/offbeat

EXPOSE 3001
VOLUME ["/app/config"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}${BASE_URL%/}/api/v1/status" > /dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/entrypoint.sh"]
CMD ["node", "server/dist/index.js"]
