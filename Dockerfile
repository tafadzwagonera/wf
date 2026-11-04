FROM node:22.17-alpine

RUN apk add --no-cache git bash ripgrep

ENV USE_BUILTIN_RIPGREP=0

RUN npm install -g @anthropic-ai/claude-code@2.1.316 @openai/codex@0.164.0

WORKDIR /app

COPY . .

RUN yarn install --frozen-lockfile --ignore-scripts && \
    node scripts/postinstall.js && \
    yarn build

ENTRYPOINT ["node", "dist/main.js"]
CMD ["--help"]
