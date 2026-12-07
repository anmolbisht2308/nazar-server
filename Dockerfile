# Nazar API for Cloud Run (or any container host). No runtime dependencies:
# Node 22 strips the TypeScript types itself.
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY src ./src
USER node
CMD ["node", "src/index.ts"]
