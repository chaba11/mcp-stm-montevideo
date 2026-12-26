FROM node:22.23.4-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci --include=dev
COPY . .
RUN npm run build-stm-data
RUN npm run build && npm prune --omit=dev

FROM node:22.23.4-alpine
WORKDIR /app
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./
COPY --from=builder /app/package.json ./dist/
ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://localhost:3000/api/health || exit 1
USER node
# Live heap is ~55 MB. Schedules stay on disk; these caps stop V8 from hoarding garbage.
CMD ["node", "--max-semi-space-size=2", "--max-old-space-size=128", "dist/api/index.js"]
