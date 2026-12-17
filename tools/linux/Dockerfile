# Linux test environment. Linux is the reference platform: everything must
# pass here, whatever the developer's own machine is.
# Debian 12 (bookworm), GCC, Node 22, Go, Hamlib, PostgreSQL.
# Usage: npm run check:linux
FROM golang:1-bookworm AS go

FROM node:22-bookworm

# libhamlib-utils: rigctl, used to check the CI-V emulator against Hamlib.
# postgresql: the smoke test runs the app on a real Postgres server.
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential libhamlib-utils postgresql \
 && rm -rf /var/lib/apt/lists/* \
 && sed -i 's/scram-sha-256$/trust/' /etc/postgresql/*/main/pg_hba.conf

COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:/root/go/bin:$PATH \
    GOTOOLCHAIN=local \
    HAMLIB_REQUIRED=1 \
    SMOKE_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres

# The checks call `cc` and `c++`; on Linux these are GCC.
WORKDIR /src
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
RUN npm ci --no-fund --no-audit
COPY go.mod go.sum ./
RUN go mod download
COPY . .

# Contracts, typecheck, unit tests (TypeScript and Go, including the CI-V
# emulator against Hamlib rigctl), production build, then an end-to-end
# smoke test of the built app over HTTP and SSE, on Postgres. (Unit tests
# use PGlite, Postgres in WebAssembly, so they need no server.)
CMD ["sh", "-c", "service postgresql start >/dev/null && uname -sm && cc --version | head -1 && node --version && go version && rigctl --version && psql --version && npm run verify"]
