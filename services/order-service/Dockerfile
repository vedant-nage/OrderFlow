FROM node:20-alpine AS build
WORKDIR /app
COPY services/order-service/package*.json ./
COPY services/order-service/tsconfig.json ./
COPY services/order-service/src ./src
RUN npm ci && npm run build
COPY database/migrations ./migrations

FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV MIGRATIONS_DIR=/app/migrations
COPY --from=build /app/package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/migrations ./migrations
EXPOSE 3001
USER node
CMD ["sh", "-c", "npm run db:migrate && node dist/server.js"]
