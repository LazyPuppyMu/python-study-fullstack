#!/usr/bin/env bash

# Shared by restore_pg.sh. Sourcing this file only defines functions.
load_pg_config() {
    local env_file="${PYKE_ENV_FILE:-/srv/apps/python-study-fullstack/.env}"
    local line key value
    local assignment='^[[:blank:]]*(export[[:blank:]]+)?(POSTGRES_USER|POSTGRES_DB)[[:blank:]]*=[[:blank:]]*(.*)$'
    local identifier='[A-Za-z0-9_][A-Za-z0-9_.-]*'
    local bare="^($identifier)?([[:blank:]]+#.*|[[:blank:]]*)$"
    local double_quoted="^\"($identifier)?\"[[:blank:]]*(#.*)?$"
    local single_quoted="^'($identifier)?'[[:blank:]]*(#.*)?$"

    if [[ ! -r "$env_file" || ! -f "$env_file" ]]; then
        printf 'Cannot read .env: %s\n' "$env_file" >&2
        return 1
    fi

    PG_USER=pyke
    PG_DB=pyke_db
    while IFS= read -r line || [[ -n "$line" ]]; do
        line="${line%$'\r'}"
        [[ "$line" =~ $assignment ]] || continue
        key="${BASH_REMATCH[2]}"
        value="${BASH_REMATCH[3]}"
        if [[ "$value" == \#* ]]; then
            value=''
        elif [[ "$value" =~ $bare || "$value" =~ $double_quoted || "$value" =~ $single_quoted ]]; then
            value="${BASH_REMATCH[1]}"
        else
            printf 'Unsupported literal value for %s in %s\n' "$key" "$env_file" >&2
            return 1
        fi
        case "$key" in
            POSTGRES_USER) PG_USER="${value:-pyke}" ;;
            POSTGRES_DB) PG_DB="${value:-pyke_db}" ;;
        esac
    done < "$env_file"
}

has_dump_markers() {
    LC_ALL=C awk '
        /^-- PostgreSQL database dump$/ { header = 1 }
        /^-- PostgreSQL database dump complete$/ { footer = 1 }
        END { exit !(header && footer) }
    '
}

backup_main() {
    set -euo pipefail
    umask 077
    export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    local backup_dir="${PYKE_BACKUP_DIR:-/srv/backups/pyke}"
    local container="${PYKE_PG_CONTAINER:-pyke-postgres}"
    local stamp destination
    load_pg_config

    mkdir -p -- "$backup_dir"
    exec 9>"$backup_dir/.backup.lock"
    if ! flock -w 60 9; then
        printf 'Could not acquire backup lock: %s\n' "$backup_dir" >&2
        return 1
    fi

    stamp="$(date -u +%Y%m%dT%H%M%S-%NZ)"
    destination="$backup_dir/pyke-$stamp.sql.gz"
    backup_tmp="$(mktemp -- "$backup_dir/.pg-dump.XXXXXXXX")"
    trap 'rm -f -- "$backup_tmp"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    if ! docker exec "$container" pg_dump --no-password --format=plain \
        --clean --if-exists --username="$PG_USER" --dbname="$PG_DB" \
        | gzip -c > "$backup_tmp"; then
        printf 'Backup failed for %s/%s\n' "$container" "$PG_DB" >&2
        return 1
    fi
    if ! gzip -dc -- "$backup_tmp" | has_dump_markers; then
        printf 'Backup is empty, incomplete, or corrupt\n' >&2
        return 1
    fi
    mv -- "$backup_tmp" "$destination"

    # Prune only our own completed archives, and only after publishing a valid dump.
    find "$backup_dir" -maxdepth 1 -type f \
        -name 'pyke-????????T??????-?????????Z.sql.gz' -mmin +10079 -delete
    printf '%s\n' "$destination"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    backup_main "$@"
fi
