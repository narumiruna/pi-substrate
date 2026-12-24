FROM node:26-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/agent-host/package.json packages/agent-host/
COPY packages/agent-worker/package.json packages/agent-worker/
COPY packages/template/package.json packages/template/
COPY packages/tool-worker/package.json packages/tool-worker/
COPY packages/workermode/package.json packages/workermode/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
RUN mkdir /channel && chmod 1777 /channel
COPY packages/workermode/dist packages/workermode/dist
COPY packages/workermode/tests/deployment-client.mjs ./client.mjs
COPY packages/tool-worker/dist packages/tool-worker/dist
COPY packages/tool-worker/examples/worker.mjs ./
CMD ["node", "worker.mjs", "/channel/worker.sqlite"]
