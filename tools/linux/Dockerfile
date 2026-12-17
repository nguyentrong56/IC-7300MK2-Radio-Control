# Linux test environment. Linux is the reference platform: everything must
# pass here, whatever the developer's own machine is.
# Debian 12 (bookworm), GCC, Node 22, Go, Hamlib.
# Usage: npm run check:linux
FROM golang:1-bookworm AS go

FROM node:22-bookworm

# libhamlib-utils: rigctl, used to check the CI-V emulator against Hamlib.
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential libhamlib-utils \
 && rm -rf /var/lib/apt/lists/*

COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:/root/go/bin:$PATH \
    GOTOOLCHAIN=local \
    HAMLIB_REQUIRED=1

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
# smoke test of the built app over HTTP and SSE.
CMD ["sh", "-c", "uname -sm && cc --version | head -1 && node --version && go version && rigctl --version && npm run verify"]
