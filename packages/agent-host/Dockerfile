FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/agent-host/package.json packages/agent-host/
COPY packages/agent-worker/package.json packages/agent-worker/
COPY packages/tool-worker/package.json packages/tool-worker/
COPY packages/workermode/package.json packages/workermode/
COPY packages/template/package.json packages/template/
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared/ packages/shared/
COPY packages/agent-worker/ packages/agent-worker/
COPY packages/agent-host/ packages/agent-host/
RUN npm run build --workspace packages/agent-host && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:26-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules node_modules/
COPY --from=build /app/packages/agent-worker/package.json packages/agent-worker/
COPY --from=build /app/packages/agent-worker/dist packages/agent-worker/dist/
COPY --from=build /app/packages/agent-host/package.json packages/agent-host/
COPY --from=build /app/packages/agent-host/dist packages/agent-host/dist/
COPY examples/agent-host.mjs examples/
RUN mkdir /workspace /channel /data && chown node:node /channel /data
USER node
ENTRYPOINT ["node","packages/agent-host/dist/cli.js"]
CMD ["examples/agent-host.mjs"]
