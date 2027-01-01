FROM node:26.15.1-trixie-slim@sha256:733cc443cf6497f7bbaa3e522c0367f36a806b53713eae68cbc28bfbc5e8849b AS node-base

FROM ghcr.io/voidzero-dev/vite-plus:1.12.0@sha256:3f8cc3c3c4e1ae9f506a369ac9552774e8bb51c32546f35a5dd2d41f6a49be2a AS vite-plus

FROM mwader/static-ffmpeg:9.1@sha256:dd09509d8c2152bfa601c8c20e3dd166bde906d37951b9f7e8bbd922267f5ac9 AS ffmpeg

FROM cloudflare/cloudflared:2026.12.2@sha256:1984c699f48667554b8249e4f4953bf3d217ec20a9f6974a3770fb79712087e4 AS cloudflared

FROM vite-plus AS builder

WORKDIR /app

COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc ./
COPY --chown=vp:vp backend/package.json ./backend/
COPY --chown=vp:vp frontend/package.json ./frontend/
COPY --chown=vp:vp docs/package.json ./docs/
RUN --mount=type=cache,target=/home/vp/.local/share/pnpm/store,uid=1000,gid=1000 \
    vp install --frozen-lockfile --filter aurral --filter aurral-frontend

COPY --chown=vp:vp frontend/ ./frontend/
COPY --chown=vp:vp backend/ ./backend/
COPY --chown=vp:vp lib/ ./lib/
COPY --chown=vp:vp scripts/build-backend.mts ./scripts/
ARG APP_VERSION=unknown
ARG GITHUB_REPO=lklynet/aurral
ARG RELEASE_CHANNEL=stable
ARG VITE_SUPPORTER_CHECKOUT_URL
ENV VITE_APP_VERSION=$APP_VERSION
ENV VITE_GITHUB_REPO=$GITHUB_REPO
ENV VITE_RELEASE_CHANNEL=$RELEASE_CHANNEL
RUN pnpm --filter aurral-frontend run build && pnpm run build:backend

FROM vite-plus AS backend-deps

WORKDIR /app

COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc ./
COPY --chown=vp:vp backend/package.json ./backend/
COPY --chown=vp:vp frontend/package.json ./frontend/
COPY --chown=vp:vp docs/package.json ./docs/
RUN --mount=type=cache,target=/home/vp/.local/share/pnpm/store,uid=1000,gid=1000 \
    vp install --frozen-lockfile --prod --filter aurral --filter aurral-backend && \
    rm node_modules/.modules.yaml node_modules/.pnpm-workspace-state-v1.json node_modules/.pnpm/lock.yaml && \
    mkdir -p out/app/backend && \
    mv node_modules out/app/ && \
    mv backend/node_modules out/app/backend/ && \
    find out -exec touch -hd @0 {} + && \
    cd out/app/backend && \
    node -e "require('sharp')"

FROM scratch AS licenses

ADD --checksum=sha256:8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903 \
    https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.1/COPYING.GPLv3 /ffmpeg
ADD --checksum=sha256:58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd \
    https://raw.githubusercontent.com/cloudflare/cloudflared/2026.12.2/LICENSE /cloudflared

# Fixed timestamps, here and in backend-deps, keep these layers byte-identical
# when a release rebuilds them, so users do not download them again. Copy them
# onto / with their parent directories: copying into /usr/local/bin or /app would
# stamp new parent directories with the build time and change every layer.
FROM node-base AS tools

RUN --mount=from=ffmpeg,target=/src --mount=from=licenses,target=/licenses \
    licenses=/ffmpeg/usr/local/share/licenses/ffmpeg && \
    mkdir -p /ffmpeg/usr/local/bin && \
    cp /src/ffmpeg /ffmpeg/usr/local/bin/ && \
    install -Dm644 /licenses/ffmpeg "$licenses/COPYING.GPLv3" && \
    version="$(/src/ffmpeg -version | sed -n 's/^ffmpeg version \([0-9.]*\).*/\1/p')" && \
    printf '%s\n' \
    "FFmpeg is licensed under the GNU General Public License, version 3 or later." \
    "Source code: https://ffmpeg.org/releases/ffmpeg-${version:?}.tar.xz" \
    "How this copy was built: https://github.com/wader/static-ffmpeg" \
    > "$licenses/README" && \
    find /ffmpeg -exec touch -d @0 {} +

RUN --mount=from=cloudflared,target=/src --mount=from=licenses,target=/licenses \
    mkdir -p /cloudflared/usr/local/bin && \
    cp /src/usr/local/bin/cloudflared /cloudflared/usr/local/bin/ && \
    install -Dm644 /licenses/cloudflared /cloudflared/usr/local/share/licenses/cloudflared/LICENSE && \
    find /cloudflared -exec touch -d @0 {} +

ADD --chmod=755 --checksum=sha256:64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf \
    https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp \
    /yt-dlp/usr/local/bin/yt-dlp
RUN find /yt-dlp -exec touch -d @0 {} +

FROM node-base AS runtime

WORKDIR /app

RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    fontconfig \
    fonts-dejavu-core \
    fonts-noto-color-emoji \
    fonts-noto-cjk \
    python3 \
    ca-certificates \
    libjemalloc2 \
    tini \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /usr/share/fonts/opentype/noto/NotoSerifCJK-*.ttc /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc \
    && fc-cache -f \
    && groupadd --gid 1001 nodejs \
    && useradd --uid 1001 --gid nodejs --shell /usr/sbin/nologin --create-home nodejs \
    && mkdir -p /config \
    && chown -R nodejs:nodejs /config

ENV LD_PRELOAD=libjemalloc.so.2 \
    MALLOC_CONF=narenas:2,background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:0 \
    XDG_CACHE_HOME=/tmp

COPY --link --from=tools /ffmpeg/ /
COPY --link --from=tools /cloudflared/ /
COPY --link --from=tools /yt-dlp/ /
ENV AURRAL_YTDLP_ASSET=yt-dlp
RUN yt-dlp --version && ffmpeg -version && cloudflared --version

COPY --link --chown=0:0 --from=backend-deps /app/out/ /

COPY --link package.json ./
COPY --link backend/ ./backend/
COPY --link lib/ ./lib/
COPY --link --from=builder /app/backend/dist ./backend/dist
COPY --link --from=builder /app/frontend/dist ./frontend/dist
COPY --link --chmod=755 backend/docker-entrypoint.sh /usr/local/bin/

ARG APP_VERSION=unknown
ENV APP_VERSION=$APP_VERSION
ARG GITHUB_REPO=lklynet/aurral
ENV GITHUB_REPO=$GITHUB_REPO

EXPOSE 3001

ENTRYPOINT ["tini", "-s", "--", "docker-entrypoint.sh"]
CMD ["node", "--max-semi-space-size=4", "--optimize-for-size", "backend/dist/server.mjs"]
