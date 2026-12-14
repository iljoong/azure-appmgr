FROM node:24-bookworm-slim
WORKDIR /worker
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --chown=node:node *.mjs ./
USER node
CMD ["node", "job.mjs"]
