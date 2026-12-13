FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y \
    python3 python3-pip ffmpeg curl ca-certificates unzip \
    && rm -rf /var/lib/apt/lists/*

RUN python3 -m pip install --break-system-packages "yt-dlp[default]"

RUN curl -fsSL https://deno.land/install.sh | sh

ENV DENO_INSTALL=/root/.deno
ENV PATH="/root/.deno/bin:${PATH}"

WORKDIR /app

COPY package.json .
RUN npm install --omit=dev

COPY server.js .

ENV PORT=3000
EXPOSE 3000

CMD ["npm", "start"]
