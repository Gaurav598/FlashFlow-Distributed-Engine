FROM node:24-alpine

WORKDIR /app

COPY --chown=node:node . .

EXPOSE 8080

USER node
CMD ["node", "server.js"]
