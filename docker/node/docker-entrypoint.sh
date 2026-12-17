#!/bin/sh
set -e

cd /var/www/html/accounting-service

echo "Starting Accounting Service..."

if [ -z "${ORDER_SERVICE_API_KEY:-}" ]; then
  echo "ORDER_SERVICE_API_KEY must be set" >&2
  exit 1
fi

echo "Checking DATABASE_URL..." 

# echo "DB (shell): $DATABASE_URL"
echo "DATABASE_URL is configured"

if [ -z "$DATABASE_URL" ]; then
  echo "DATABASE_URL is missing!"
  exit 1
fi

echo "Waiting for database..."

if [ "${RUN_MIGRATIONS:-true}" = "true" ]; then
    echo "Running Prisma migrations..."
    DATABASE_URL="$DATABASE_URL" \
    npx prisma migrate deploy --schema=./prisma/schema.prisma
fi

if [ "${RUN_SEED:-false}" = "true" ] && [ "${ACCOUNTING_ENABLE_SEED:-false}" = "true" ]; then
    echo "Running Prisma seed..."
    DATABASE_URL="$DATABASE_URL" \
    npm run prisma:seed
elif [ "${RUN_SEED:-false}" = "true" ]; then
    echo "Skipping Prisma seed because ACCOUNTING_ENABLE_SEED is not true."
fi

echo "Starting application..."

exec "$@"
