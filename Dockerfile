FROM node:24-alpine AS base

RUN apk add --no-cache \
  ffmpeg \
  bash \
  yt-dlp

WORKDIR /app

FROM base AS builder

COPY package*.json ./
RUN npm ci

COPY . .
RUN npx prisma generate
RUN npm run build

FROM base AS production

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
COPY --from=builder /app/src/generated ./src/generated
COPY --from=builder /app/prisma ./prisma

RUN mkdir -p /app/sessions /app/logs /app/temp /app/deleted-media

EXPOSE 3001

CMD ["node", "dist/index.js"]
