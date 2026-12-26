FROM grafana/k6:latest AS k6bin
FROM node:24-alpine

COPY --from=k6bin /usr/bin/k6 /usr/local/bin/k6

WORKDIR /app

COPY --chown=node:node . .

EXPOSE 8080

USER node
CMD ["node", "server.js"]
