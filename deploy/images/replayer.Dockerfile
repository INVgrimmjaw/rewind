# The replayer and the services it can replay, as one image. Replays send
# several small queries per message, so they belong next to their database.
#
# Run "npm run build" first: this copies the compiled JavaScript, so a changed
# service needs only a new top layer instead of a compiler and its dependencies.
FROM node:24-alpine
WORKDIR /app
COPY --parents package.json package-lock.json */*/package.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --parents */*/dist ./
USER node
ENTRYPOINT ["node", "apps/replayer/dist/cli.js"]
