FROM node:20-alpine AS build
WORKDIR /app
COPY services/payment-service/package*.json ./
RUN npm ci
COPY services/payment-service/tsconfig.json ./
COPY services/payment-service/src ./src
RUN npm run build

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY services/payment-service/package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
EXPOSE 3002
USER node
CMD ["node", "dist/server.js"]
