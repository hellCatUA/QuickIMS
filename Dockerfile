# syntax=docker/dockerfile:1

# ---- web app ---------------------------------------------------------------------------
FROM node:22-alpine AS web
WORKDIR /src
# carrier definitions are shared with the backend
COPY backend/app/data/couriers /src/backend/app/data/couriers
COPY frontend/package.json frontend/package-lock.json /src/frontend/
WORKDIR /src/frontend
RUN npm ci --no-audit --no-fund
COPY frontend/ /src/frontend/
RUN npm run build

# ---- server ------------------------------------------------------------------------------
FROM python:3.13-slim
# FORWARDED_ALLOW_IPS is not set here: only the reverse proxy may set X-Forwarded-For / X-Forwarded-Proto
# (never "*" - Nginx Proxy Manager passes on the X-Forwarded-For a client sends and appends the real
# address). Unless .env sets it, entrypoint.sh trusts the proxy hop only: 127.0.0.1 and the networks the
# container is attached to (docs/deployment.md, Reverse proxy headers).
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DATA_DIR=/data \
    STATIC_DIR=/app/static
# DejaVu fonts: labels are rendered by QuickIMS (Latin + Cyrillic + more)
RUN apt-get update \
 && apt-get install -y --no-install-recommends fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# constraints.txt: the exact versions the tests ran with, transitive dependencies included
COPY backend/requirements.txt backend/constraints.txt ./
RUN pip install --no-cache-dir -r requirements.txt -c constraints.txt
COPY backend/app ./app
COPY backend/migrations ./migrations
COPY --from=web /src/frontend/dist ./static
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh && mkdir -p /data
VOLUME /data
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c "import sys,urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=4).status == 200 else 1)"
ENTRYPOINT ["entrypoint.sh"]
# One worker: SQLite + in-process caches. --proxy-headers trusts X-Forwarded-* from FORWARDED_ALLOW_IPS only.
CMD ["uvicorn", "app.main:get_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
