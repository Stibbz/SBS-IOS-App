# Node 24 for the built-in node:sqlite module, which is why this image needs
# no npm install step and carries no dependencies at all.
FROM node:24-alpine

RUN apk add --no-cache tini

WORKDIR /app

# The server and the web app it serves. Nothing else is needed.
COPY server/server.js ./server/server.js
COPY SBS-PWA ./SBS-PWA

ENV NODE_ENV=production \
    PORT=8788 \
    DATA_DIR=/data \
    WEB_DIR=/app/SBS-PWA

RUN mkdir -p /data && chown -R node:node /data /app
USER node

VOLUME ["/data"]
EXPOSE 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# tini so SIGTERM reaches node and the database closes cleanly.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/server.js"]
