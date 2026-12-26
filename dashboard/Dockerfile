FROM grafana/k6:latest AS k6bin
FROM node:24-alpine

RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
            /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

COPY --from=k6bin /usr/bin/k6 /usr/local/bin/k6

WORKDIR /app

COPY --chown=node:node . .

EXPOSE 8080

USER node
CMD ["node", "server.js"]
