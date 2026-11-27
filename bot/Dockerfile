FROM node:24-slim
WORKDIR /app
COPY bot/config.mjs bot/server.mjs bot/amo.mjs ./
COPY index.html /index.html
RUN mkdir -p /data && chown -R node:node /app /data
ENV PORT=8080 DATABASE_FILE=/data/bot.sqlite
EXPOSE 8080
USER node
CMD ["node", "--env-file-if-exists=.env", "server.mjs"]
