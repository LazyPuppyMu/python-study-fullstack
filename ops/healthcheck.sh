#!/usr/bin/env bash
set -uo pipefail

failed=0
printf '=== Containers ===\n'
for container in pyke-postgres pyke-backend pyke-caddy; do
    if details="$(docker inspect --type container \
        --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}' \
        "$container")"; then
        read -r state health restarts <<< "$details"
        printf '%-15s %-12s health=%-10s restarts=%s\n' "$container" "$state" "$health" "$restarts"
        if [[ "$state" != running || ( "$health" != healthy && "$health" != none ) ]]; then
            failed=1
        fi
    else
        printf '%s: cannot inspect container\n' "$container" >&2
        failed=1
    fi
done

printf '\n=== Disk ===\n'
df -hP / /srv || failed=1
if [[ -d /srv/backups/pyke ]]; then
    df -hP /srv/backups/pyke || failed=1
fi

printf '\n=== Memory and swap ===\n'
free -h || failed=1

printf '\n=== Backend HTTP ===\n'
probe_url="${PYKE_HEALTH_URL:-http://127.0.0.1:8000/api/health}"
if ! timeout 12s docker exec -i pyke-backend python3 - "$probe_url" <<'PY'
import http.client
import sys
from urllib.parse import urlsplit

url = urlsplit(sys.argv[1])
if url.scheme not in ("http", "https") or not url.hostname:
    sys.exit("Invalid PYKE_HEALTH_URL")
client = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
path = url.path or "/"
if url.query:
    path += "?" + url.query
try:
    conn = client(url.hostname, url.port, timeout=8)
    try:
        conn.request("GET", path)
        status = conn.getresponse().status
    finally:
        conn.close()
except (OSError, ValueError, http.client.HTTPException) as exc:
    sys.exit(f"HTTP probe failed: {exc}")
print(f"GET {path}: HTTP {status}")
sys.exit(0 if 200 <= status < 300 else 1)
PY
then
    printf 'Backend probe failed. Set PYKE_HEALTH_URL to a reachable, unauthenticated health endpoint if needed.\n' >&2
    failed=1
fi

exit "$failed"
