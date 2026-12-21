FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY app/ .
RUN node scripts/prepare-docker-build.mjs && npm ci --include=dev && npm run build
RUN sed 's|/app/__APP__/|/app/__APP__-stage/|g' dist/index.html > /tmp/stage.html

FROM nginxinc/nginx-unprivileged:stable-alpine
COPY default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist/ /usr/share/nginx/html/app/__APP__/
COPY --from=build /tmp/stage.html /usr/share/nginx/html/app/__APP__-stage/index.html
EXPOSE 8080
