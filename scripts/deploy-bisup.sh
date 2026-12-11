#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

if [[ "${1:-}" != "--apply" ]]; then
  printf '%s\n' "Run with --apply during the approved maintenance window. See docs/deployment-guide.md."
  exit 2
fi

: "${BISUP_DATABASE_URL:?Set the direct Postgres connection URL}"
: "${BISUP_BACKUP_DIR:?Set the backup destination outside the checkout}"
: "${BISUP_STORAGE_DIR:?Set the mounted Supabase storage directory}"
: "${BISUP_HEALTH_URL:?Set the app health URL, such as https://chat.bisup.com/login}"
: "${NEXT_PUBLIC_SUPABASE_URL:?Set the Supabase API URL}"
: "${NEXT_PUBLIC_SUPABASE_ANON_KEY:?Set the Supabase anonymous key}"
: "${SUPABASE_SERVICE_ROLE_KEY:?Set the server-only service role key}"
: "${ENCRYPTION_KEY:?Set the existing encryption key}"
: "${META_APP_SECRET:?Set the Meta app secret}"

if [[ ! "$ENCRYPTION_KEY" =~ ^[[:xdigit:]]{64}$ ]]; then
  printf '%s\n' "ENCRYPTION_KEY must contain 64 hexadecimal characters."
  exit 2
fi

for command in git node npm pg_dump pg_restore tar supabase pm2 curl realpath; do
  command -v "$command" >/dev/null
done
[[ "$BISUP_BACKUP_DIR" = /* && "$BISUP_STORAGE_DIR" = /* && -d "$BISUP_STORAGE_DIR" ]]
[[ "$BISUP_HEALTH_URL" = https://* ]]
cd "$(git rev-parse --show-toplevel)"
backup_root="$(realpath -m -- "$BISUP_BACKUP_DIR")"
case "$backup_root/" in
  "$(pwd -P)/"*) printf '%s\n' "Backups must be stored outside the checkout."; exit 2 ;;
esac
pm2 describe bisup-chat >/dev/null
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 12)) process.exit(1)'

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup="${BISUP_BACKUP_DIR%/}/$stamp"
mkdir -p -- "$BISUP_BACKUP_DIR"
mkdir -- "$backup"
git rev-parse HEAD > "$backup/release-commit"

npm ci
npm run build

application_stopped=false
migration_started=false
on_error() {
  local code="$?"
  if [[ "$application_stopped" == true && "$migration_started" == false ]]; then
    printf '%s\n' "Backup failed before migration. Restore the previous application release if this checkout replaced it."
  fi
  printf 'Deployment stopped with status %s. Inspect backups at %s and follow the rollback guide.\n' "$code" "$backup" >&2
  exit "$code"
}
trap on_error ERR

pm2 stop bisup-chat
application_stopped=true
PGDATABASE="$BISUP_DATABASE_URL" pg_dump --format=custom --file="$backup/database.dump"
pg_restore --list "$backup/database.dump" > "$backup/database.contents"
tar -C "$BISUP_STORAGE_DIR" -czf "$backup/storage.tar.gz" .
tar -tzf "$backup/storage.tar.gz" > "$backup/storage.contents"

# Existing self-hosted databases must already have accurate migration history.
migration_started=true
supabase db push --db-url "$BISUP_DATABASE_URL"
unset BISUP_DATABASE_URL
pm2 restart bisup-chat --update-env
application_stopped=false

curl --fail --silent --show-error --output /dev/null --retry 5 --retry-all-errors \
  --retry-delay 2 --max-time 10 "$BISUP_HEALTH_URL"
printf 'HTTP health check passed. Deployment backups are in %s.\n' "$backup"
