FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY ops/install-cli.sh /tmp/install-cli.sh
RUN sh /tmp/install-cli.sh && rm /tmp/install-cli.sh
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src/ src/
COPY web/ web/
RUN install -d -m 0700 -o node -g node /data /credentials && install -d -m 0755 /projects
USER node
ENV NODE_ENV=production ZEN_REQUIRE_RO_MOUNTS=1
EXPOSE 8787
CMD ["node", "src/main.ts"]
