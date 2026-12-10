# Stage 1: dipendenze npm. Gli eventuali tool di compilazione restano qui
# e non finiscono nell'immagine finale.
FROM node:22-alpine AS deps

WORKDIR /app

RUN apk add --no-cache python3 make g++

COPY package*.json ./
RUN npm ci --omit=dev

# Stage 2: runtime
FROM node:22-alpine

WORKDIR /app

# ffmpeg per l'audio, python3 + yt-dlp come ultimo fallback; pip serve solo per installarlo
RUN apk add --no-cache ffmpeg python3 \
    && apk add --no-cache --virtual .pip py3-pip \
    && pip3 install --no-cache-dir --break-system-packages yt-dlp \
    && apk del .pip

# I file vengono copiati gia' di proprieta' di node: un chown -R dopo le COPY
# riscriveva tutto node_modules in un nuovo layer, raddoppiandone il peso.
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node . .

# /app l'ha creata WORKDIR come root e --chown vale solo per i file copiati: il bot
# deve poterci creare music/ all'avvio (la cartella vuota non e' nel repo)
RUN chown node:node /app
USER node

EXPOSE 8889

# --max-old-space-size=400: limita la RAM di Node a 400MB
# --expose-gc: permette al codice di chiamare global.gc() per pulire la RAM
CMD ["node", "--max-old-space-size=400", "--expose-gc", "index.js"]
