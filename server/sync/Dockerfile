FROM node:22-alpine
WORKDIR /app

# Runtime deps for the API only (pg), from the server's own manifest. The
# previous version ran `npm ci` on the FRONTEND package.json, pulling React,
# xlsx and ~40 UI packages into this image to get one module.
COPY server/sync/package.json ./server/sync/
RUN cd server/sync && npm install --omit=dev --no-audit --no-fund

COPY server/ server/

EXPOSE 8788
CMD ["node", "server/sync/sync-server.mjs"]
