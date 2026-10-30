# stentor:Discord 閘道 + 音樂播放。
#
# 三個階段:build 裝全部相依並編譯 TypeScript,prod-deps 只裝 production 相依,
# runtime 只帶 node_modules 與 dist。音樂需要三樣系統工具,都在 runtime 階段裝:
#   ffmpeg           把 yt-dlp 吐出的音訊轉成 PCM
#   yt-dlp           YouTube 抽取(釘版本,升級改 ARG;不用 apt 的,那個太舊)
#   fonts-noto-cjk   卡片上的中日文字(Windows 上用微軟正黑體,容器裡用這個)
#
# @napi-rs/canvas 走預編譯二進位;@discordjs/opus 在 Debian 12(glibc 2.36)沒有
# 對應的預編譯檔,會從原始碼編,所以兩個安裝階段要有 python3 / make / g++,
# runtime 不帶這些。

ARG NODE_VERSION=22
ARG PNPM_VERSION=11.10.0
ARG YTDLP_VERSION=2026.10.26

# ── build ────────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-bookworm-slim AS build
ARG PNPM_VERSION
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# ── prod-deps:乾淨的 production node_modules ────────────────────────────
FROM node:${NODE_VERSION}-bookworm-slim AS prod-deps
ARG PNPM_VERSION
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# --ignore-scripts:package.json 的 prepare 會跑 husky(devDependency,production 沒有);
# 跳過全部 lifecycle 之後只把 opus 這個原生模組補編回來。
RUN pnpm install --frozen-lockfile --prod --ignore-scripts \
  && pnpm rebuild @discordjs/opus

# ── runtime ──────────────────────────────────────────────────────────────
FROM node:${NODE_VERSION}-bookworm-slim
ARG YTDLP_VERSION
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg fonts-noto-cjk fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL -o /usr/local/bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp_linux" \
  && chmod +x /usr/local/bin/yt-dlp \
  && yt-dlp --version \
  && ffmpeg -version | head -1

WORKDIR /app
ENV NODE_ENV=production \
    FFMPEG_PATH=ffmpeg \
    YTDLP_PATH=yt-dlp
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
CMD ["node", "dist/index.js"]
