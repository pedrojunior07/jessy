# ── Bot WhatsApp (Baileys + Node.js) ─────────────────────────────────────
FROM node:20-slim

# Dependências nativas mínimas
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Instala dependências primeiro (cache de layers)
COPY package*.json ./
RUN npm ci --omit=dev

# Copia código fonte
COPY src/ ./src/

# Pasta de sessão persistente (montada como volume)
RUN mkdir -p auth

ENV NODE_ENV=production

EXPOSE 3001

CMD ["node", "src/index.js"]
