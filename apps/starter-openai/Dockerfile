FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY . .
RUN node scripts/prepare-docker-build.mjs \
    && npm ci --include=dev \
    && npm run build \
    && node scripts/render-nginx.mjs /out

FROM nginxinc/nginx-unprivileged:stable-alpine AS runtime
COPY --from=build /out/default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /out/html/ /usr/share/nginx/html/
EXPOSE 8080
