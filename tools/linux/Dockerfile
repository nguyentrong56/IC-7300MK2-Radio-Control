# Linux test environment. Linux is the reference platform: everything must
# pass here, whatever the developer's own machine is.
# Debian 12 (bookworm), GCC, Node 22.
FROM node:22-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential \
 && rm -rf /var/lib/apt/lists/*

# The checks call `cc` and `c++`; on Linux these are GCC.
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY . .

CMD ["sh", "-c", "uname -sm && cc --version | head -1 && npm run check"]
