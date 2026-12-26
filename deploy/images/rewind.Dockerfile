# Everything that Rewind runs in a container, and the services it can replay.
# Which program to run is decided in deploy/compose.
#
# Built by apps/replayer/src/image.ts after "npm run build". This copies the compiled JavaScript, so a changed
# service needs only a new top layer instead of a compiler and its dependencies.
FROM node:24-alpine
WORKDIR /app
COPY --parents package.json package-lock.json */*/package.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --parents */*/dist fixtures ./
# Replays use the bundled services, which apps/replayer/src/image.ts creates.
ENV REWIND_BUNDLED=1
USER node
ENTRYPOINT ["node"]
