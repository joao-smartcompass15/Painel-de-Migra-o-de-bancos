# ---- dependências ----
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- runtime ----
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PAINEL_HOST=0.0.0.0 \
    PAINEL_PORT=4871 \
    PAINEL_DADOS=/data \
    PAINEL_CONFIAR_PROXY=1
RUN addgroup -S app && adduser -S app -G app && mkdir /data && chown app:app /data
COPY --from=deps /app/node_modules ./node_modules
COPY package.json servidor.mjs configuracao.mjs autenticacao.mjs pagina.html ./
COPY configs ./configs
USER app
VOLUME /data
EXPOSE 4871
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:4871/saude || exit 1
CMD ["node", "servidor.mjs"]
