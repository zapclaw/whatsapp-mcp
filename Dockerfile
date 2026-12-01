# Remote endpoint image (serve mode). Built and run by the release workflow.
FROM node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914 AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build

FROM node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914 AS runtime
LABEL io.modelcontextprotocol.server.name="app.zapclaw/whatsapp"
LABEL org.opencontainers.image.source="https://github.com/zapclaw/whatsapp-mcp"
LABEL org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
COPY package.json package-lock.json ./
# The lock file is needed only by npm ci; the final image keeps dist, package.json and node_modules.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force && rm package-lock.json
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8080
# No ZAPCLAW_API_KEY here: serve refuses to start when one is set.
CMD ["node", "dist/cli.js", "serve"]
