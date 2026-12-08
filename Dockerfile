# Remote endpoint image (serve mode). Built and run by the release workflow.
FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build

FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS runtime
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
