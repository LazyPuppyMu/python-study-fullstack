#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# -ne 1 || "$1" != *.sql.gz || ! -f "$1" || ! -r "$1" ]]; then
    printf 'Usage: %s /path/to/backup.sql.gz\n' "${0##*/}" >&2
    exit 2
fi
archive="$1"
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=backup_pg.sh
source "$script_dir/backup_pg.sh"
load_pg_config
container="${PYKE_PG_CONTAINER:-pyke-postgres}"
target_db="${PYKE_RESTORE_DB:-$PG_DB}"
if [[ ! "$target_db" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]]; then
    printf 'Invalid target DB name: %s\n' "$target_db" >&2
    exit 2
fi

# Verify CRC and SQL markers before letting psql read any SQL.
work_dir="$(mktemp -d)"
trap 'rm -f -- "$work_dir/dump.sql"; rmdir -- "$work_dir"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
sql_file="$work_dir/dump.sql"
if ! gzip -dc -- "$archive" > "$sql_file" || ! has_dump_markers < "$sql_file"; then
    printf 'Invalid backup: %s\n' "$archive" >&2
    exit 1
fi

printf 'Backup: %s\nTarget: %s / %s (role %s)\n' "$archive" "$container" "$target_db" "$PG_USER" >&2
printf 'Existing objects named in the dump can be dropped and replaced.\n' >&2
if ! { printf 'Type RESTORE %s to continue: ' "$target_db" >/dev/tty &&
    IFS= read -r confirmation </dev/tty; }; then
    printf '\nRestore cancelled: an interactive terminal is required.\n' >&2
    exit 1
fi
if [[ "$confirmation" != "RESTORE $target_db" ]]; then
    printf 'Restore cancelled.\n' >&2
    exit 1
fi

if ! docker exec -i "$container" psql -X --no-password --set=ON_ERROR_STOP=1 \
    --single-transaction --username="$PG_USER" --dbname="$target_db" --file=- < "$sql_file"; then
    printf 'Restore failed for %s/%s\n' "$container" "$target_db" >&2
    exit 1
fi
printf 'Restore completed: %s/%s\n' "$container" "$target_db"
