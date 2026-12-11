FROM node:20-alpine AS build
WORKDIR /app
COPY services/outbox-worker/package*.json ./
RUN npm ci
COPY services/outbox-worker/tsconfig.json ./
COPY services/outbox-worker/src ./src
RUN npm run build

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
USER node
CMD ["node", "dist/index.js"]
