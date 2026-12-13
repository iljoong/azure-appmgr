FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY app/ .
RUN node scripts/prepare-docker-build.mjs && npm ci --include=dev && npm run build

FROM nginxinc/nginx-unprivileged:stable-alpine
COPY default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist/ /usr/share/nginx/html/app/__APP__/
EXPOSE 8080
