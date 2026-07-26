# ── Flask Tools API (Python) ──────────────────────────────────────────────
FROM python:3.12-slim

# FFmpeg + dependências do sistema
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libreoffice \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Instala dependências Python (cache de layers)
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt gunicorn

# Copia código
COPY app.py .
COPY db.py .
COPY cv_generator.py .

# Pasta de downloads (partilhada com o bot via volume)
RUN mkdir -p downloads

EXPOSE 5000

# Produção: gunicorn com 4 workers, timeout generoso para downloads longos
CMD ["gunicorn", \
     "--workers", "4", \
     "--bind", "0.0.0.0:5000", \
     "--timeout", "300", \
     "--keep-alive", "5", \
     "--access-logfile", "-", \
     "app:app"]
