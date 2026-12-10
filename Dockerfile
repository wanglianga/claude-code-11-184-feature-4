# ---------- 前端构建 ----------
FROM node:22-bookworm AS webbuild
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --registry=https://registry.npmmirror.com
COPY web/ ./
RUN npm run build

# ---------- 后端构建 ----------
FROM node:22-bookworm AS serverbuild
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --registry=https://registry.npmmirror.com
COPY server/ ./
RUN npm run build && npm prune --omit=dev

# ---------- 运行时 ----------
FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip fonts-wqy-zenhei \
  && rm -rf /var/lib/apt/lists/* \
  && pip3 install --break-system-packages \
       -i https://pypi.tuna.tsinghua.edu.cn/simple \
       pillow numpy imageio-ffmpeg

WORKDIR /app
COPY --from=webbuild /app/web/dist web/dist
COPY --from=serverbuild /app/server/dist server/dist
COPY --from=serverbuild /app/server/node_modules server/node_modules
COPY server/package.json server/package.json
COPY media-gen/ media-gen/
COPY docker-entrypoint.sh docker-entrypoint.sh
RUN chmod +x docker-entrypoint.sh

ENV PORT=8080 \
    HOST=0.0.0.0 \
    MEDIA_ROOT=/app/media \
    DATA_DIR=/app/data \
    WEB_DIST=/app/web/dist \
    DATABASE_URL=postgres://ccdev:ccdev@db:5432/ccdev

EXPOSE 8080
VOLUME ["/app/media", "/app/data"]
ENTRYPOINT ["/app/docker-entrypoint.sh"]
