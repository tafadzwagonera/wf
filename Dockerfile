FROM node:22.17-alpine

RUN apk add --no-cache git

WORKDIR /app

COPY . .

RUN yarn install --frozen-lockfile --ignore-scripts && \
    node scripts/postinstall.js && \
    yarn build

ENTRYPOINT ["node", "dist/main.js"]
CMD ["--help"]
