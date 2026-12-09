FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY index.mjs smoke.mjs registry.sample.json ./
COPY scripts/ scripts/
COPY src/ src/
COPY public/ public/
ARG RELEASE_ID=local
RUN printf '%s\n' "$RELEASE_ID" > release-id.txt
USER node
EXPOSE 3000
CMD ["node", "index.mjs"]
