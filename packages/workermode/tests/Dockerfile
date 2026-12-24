FROM node:26-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/template/package.json packages/template/
COPY packages/tool-worker/package.json packages/tool-worker/
COPY packages/workermode/package.json packages/workermode/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY packages/tool-worker/dist packages/tool-worker/dist
COPY packages/tool-worker/examples/worker.mjs ./
CMD ["node", "worker.mjs"]
