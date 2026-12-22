FROM node:22-alpine

WORKDIR /app

COPY --chown=root:node package.json ./
COPY --chown=root:node src ./src
COPY --chown=root:node public ./public

RUN mkdir -p /app/data && chown -R node:node /app/data && chmod -R u+rwX,g+rX,o=rX /app

ENV NODE_ENV=production
ENV PORT=3000

USER node

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health/live || exit 1

CMD ["node", "--max-old-space-size=256", "src/index.mjs"]
