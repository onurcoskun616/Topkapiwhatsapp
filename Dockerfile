# Topkapı WhatsApp Merkezi — panel + backend tek imaj
# Panel derlenir ve backend tarafından aynı adresten sunulur.

# ---------- 1) Panel derlemesi ----------
FROM node:22-alpine AS panel
WORKDIR /panel
COPY panel/package.json panel/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY panel/ ./
# Panel API'ye aynı adresten bağlanır (boş = aynı kaynak)
ENV VITE_API_URL=""
RUN npx vite build

# ---------- 2) Backend ----------
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PANEL_DIST=/app/panel-dist \
    MEDIA_DIR=/data/media \
    PORT=3000
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY backend/ ./
COPY --from=panel /panel/dist ./panel-dist
RUN mkdir -p /data/media && chown -R node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1
CMD ["node", "src/server.js"]
