# AI Atlas India CRM — Production Dockerfile
# Optimized for Render Free Web Service (Node.js + Python + SQLite)
# Target: crm.aiatlasindia.com | Budget: ₹0/month

FROM node:20-bookworm-slim

# Set environment
ENV NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    PYTHON_PATH=/opt/venv/bin/python \
    PATH="/opt/venv/bin:$PATH" \
    PORT=3000 \
    ATLAS_DB_PATH=/app/data/atlas.db \
    ATLAS_SEED_DB_PATH=/app/seeds/seed.db

# Install system dependencies: Python3, venv, ca-certificates, sqlite3, curl
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    python3-venv \
    sqlite3 \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Set up isolated Python virtual environment
RUN python3 -m venv /opt/venv

# Set application working directory
WORKDIR /app

# Install Python dependencies first for caching efficiency
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Install Node.js production dependencies
COPY package*.json ./
RUN npm ci --only=production

# Copy application source code
COPY . .

# Ensure data and dist directories exist with proper permissions
RUN mkdir -p /app/data /app/dist

# Normalize line endings on entrypoint script and make executable
RUN sed -i 's/\r$//' /app/scripts/entrypoint.sh && chmod +x /app/scripts/entrypoint.sh

# Expose default HTTP port
EXPOSE 3000

# Container healthcheck probing homepage HTTP status
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:${PORT:-3000}/ || exit 1

# Start container via entrypoint
ENTRYPOINT ["/app/scripts/entrypoint.sh"]
