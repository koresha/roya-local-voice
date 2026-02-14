FROM node:20-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --ignore-scripts

COPY app ./app
COPY server ./server
COPY README.md ./README.md

ENV NODE_ENV=production
ENV PORT=4173
ENV ROYA_PERSISTENCE=1

EXPOSE 4173

CMD ["node", "server/server.js"]
