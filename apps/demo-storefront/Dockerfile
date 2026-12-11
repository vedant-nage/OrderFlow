FROM node:22-alpine

WORKDIR /app
COPY apps/demo-storefront/package.json apps/demo-storefront/package-lock.json ./
RUN npm ci
COPY apps/demo-storefront/ ./
RUN chown -R node:node /app

USER node
EXPOSE 5174
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]
