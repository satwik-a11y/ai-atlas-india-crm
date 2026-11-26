#!/bin/sh
set -e

echo "=================================================="
echo "  AI Atlas India CRM — Starting Production Container"
echo "  Target Domain: crm.aiatlasindia.com"
echo "  Node Version: $(node -v)"
echo "  Python Version: $(python3 --version)"
echo "  Port: ${PORT:-3000}"
echo "  ATLAS_DB_PATH: ${ATLAS_DB_PATH:-/app/data/atlas.db}"
echo "=================================================="

# Ensure data and dist directories exist
mkdir -p /app/data /app/dist

# Launch the production server (handles startup database hydration & listener)
exec node src/serve.js
