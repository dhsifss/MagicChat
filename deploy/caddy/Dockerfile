FROM rust:1.100-bookworm AS sdk-core
RUN rustup target add wasm32-unknown-unknown
WORKDIR /sdk
COPY client/sdk/Cargo.toml client/sdk/Cargo.lock ./
COPY client/sdk/core ./core
RUN cargo build --locked --release --target wasm32-unknown-unknown

FROM node:24-bookworm-slim AS client-build

WORKDIR /src/client/web

ARG CLIENT_BUILD_COMMIT=development
ENV VITE_CLIENT_BUILD_COMMIT=${CLIENT_BUILD_COMMIT}

RUN corepack enable && corepack prepare pnpm@10.32.1 --activate

COPY client/web/package.json client/web/pnpm-lock.yaml client/web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY client/sdk/ /src/client/sdk/
COPY scripts/build-client-sdk.mjs /src/scripts/build-client-sdk.mjs
COPY --from=sdk-core /sdk/target/wasm32-unknown-unknown/release/dianbao_core.wasm /src/client/sdk/target/wasm32-unknown-unknown/release/dianbao_core.wasm
RUN cd /src/client/sdk && npm ci --ignore-scripts && node scripts/copy.mjs && npm exec tsc
COPY client/web/ ./
COPY client/shared/ /src/client/shared/
COPY assets/fonts/ /src/assets/fonts/
COPY client/admin/public/assets/avatars/builtin /src/client/admin/public/assets/avatars/builtin
RUN pnpm exec tsc -b && pnpm exec vite build

FROM node:24-bookworm-slim AS admin-build

WORKDIR /src/client/admin

RUN corepack enable && corepack prepare pnpm@10.32.1 --activate

COPY client/admin/package.json client/admin/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY client/admin/ ./
RUN pnpm build

FROM alpine:3.22 AS bootstrap-certificate

RUN apk add --no-cache openssl \
  && mkdir -p /out \
  && openssl req -x509 -nodes -newkey rsa:2048 -sha256 -days 3650 \
    -subj "/CN=bootstrap.invalid" \
    -addext "subjectAltName=DNS:bootstrap.invalid" \
    -keyout /out/tls.key \
    -out /out/tls.crt \
  && chmod 600 /out/tls.key \
  && chmod 644 /out/tls.crt

FROM caddy:2-alpine

COPY deploy/caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=bootstrap-certificate /out /etc/caddy/bootstrap
COPY --from=client-build /src/client/web/dist /srv/client
COPY --from=admin-build /src/client/admin/dist /srv/admin

RUN caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

EXPOSE 80 443 1443
