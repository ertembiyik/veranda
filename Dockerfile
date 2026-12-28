# The Bun host in a container: `veranda serve` with its rooms in /data. Mount a disk there, or they go with the container.
# Set ROOMS_STORE to a Postgres URL to keep them in a database instead.
FROM oven/bun:1.4.5-alpine
WORKDIR /app
COPY package.json bun.lock ./
# The `prepare` script wires git hooks, which a container has no use for.
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY src ./src
ENV PORT=8787 ROOMS_STORE=/data
EXPOSE 8787
CMD ["sh", "-c", "exec bun src/bin.ts serve --host 0.0.0.0 --port \"$PORT\""]
