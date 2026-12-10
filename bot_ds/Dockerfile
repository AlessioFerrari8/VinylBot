# Stage 1: dipendenze npm. I tool di compilazione (per @discordjs/opus) restano qui
# e non finiscono nell'immagine finale.
FROM node:22-alpine AS deps

WORKDIR /app

RUN apk add --no-cache python3 make g++ opus-dev libtool autoconf automake

COPY package*.json ./
RUN npm ci --omit=dev

# Stage 2: runtime
FROM node:22-alpine

WORKDIR /app

# ffmpeg per l'audio, python3 + yt-dlp come ultimo fallback; pip serve solo per installarlo
RUN apk add --no-cache ffmpeg opus python3 \
    && apk add --no-cache --virtual .pip py3-pip \
    && pip3 install --no-cache-dir --break-system-packages yt-dlp \
    && apk del .pip

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# niente root a runtime: /app/data e' il volume con tokens.json
RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 8888

# --max-old-space-size=400: limita la RAM di Node a 400MB
# --expose-gc: permette al codice di chiamare global.gc() per pulire la RAM dopo la generazione del token
CMD ["node", "--max-old-space-size=400", "--expose-gc", "index.js"]
