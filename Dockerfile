FROM node:22-slim AS base
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY server ./server
COPY db ./db
COPY scripts ./scripts
COPY index.html app.js styles.css pages.css logo-sources.json ./
COPY images ./images

EXPOSE 3000
CMD ["node", "server.js"]
