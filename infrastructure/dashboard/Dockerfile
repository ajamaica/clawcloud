FROM node:18-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY . .

# App Platform sets PORT automatically; default to 8080 for DO compatibility
ENV PORT=8080
ENV DATA_DIR=/data/clawcloud
ENV NODE_ENV=production

RUN mkdir -p /data/clawcloud/customers /data/clawcloud/templates

EXPOSE 8080

CMD ["node", "server.js"]
