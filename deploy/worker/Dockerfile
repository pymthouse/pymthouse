# The PymtHouse worker (docs/adr-money-events.md): consumes the settlement Kafka's PymtHouse commands and
# carries PymtHouse's money flows on. Built from this repo; runs next to the settlement Kafka on Railway.
FROM node:24-slim

WORKDIR /app
COPY package.json package-lock.json ./
# tsx runs the TypeScript sources, so dev dependencies are installed too; no package needs an install script.
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

COPY tsconfig.json ./
COPY src ./src

ENV NODE_ENV=production
USER node
CMD ["node", "--import", "tsx", "src/worker/main.ts"]
