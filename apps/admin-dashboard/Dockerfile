FROM node:22-alpine

WORKDIR /app
COPY apps/admin-dashboard/package.json apps/admin-dashboard/package-lock.json ./
RUN npm ci
COPY apps/admin-dashboard/ ./
RUN chown -R node:node /app

USER node
EXPOSE 5173
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]
