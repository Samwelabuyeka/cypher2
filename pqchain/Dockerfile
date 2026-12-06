FROM python:3.12-slim-trixie
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl && openssl version | grep -E "OpenSSL 3\.[5-9]" && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY pyproject.toml README.md ./
COPY src ./src
RUN pip install --no-cache-dir .
RUN useradd --system --uid 10001 --create-home pqchain && mkdir -p /var/lib/pqchain && chown -R pqchain:pqchain /app /var/lib/pqchain
USER pqchain
ENV PQCHAIN_DB=/var/lib/pqchain/node.sqlite3 PYTHONUNBUFFERED=1
EXPOSE 8000
CMD ["uvicorn","pqchain.api:app","--host","0.0.0.0","--port","8000","--workers","1","--proxy-headers","--forwarded-allow-ips",""]
