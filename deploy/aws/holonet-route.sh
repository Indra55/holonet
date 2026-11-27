#!/usr/bin/env bash
set -euo pipefail
umask 022

routes=/var/lib/holonet/routes
action=${1:-}
slug=${2:-}
[[ $slug =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] || exit 2
case "$action:$#" in
    set:3)
        port=$3
        [[ $port =~ ^[0-9]{4,5}$ ]] && (( 10#$port >= 1024 && 10#$port <= 65535 )) || exit 2
        ;;
    remove:2) ;;
    *) exit 2 ;;
esac

exec 9>/run/lock/holonet-routes.lock
flock 9
domain=$(<"$routes/domain")
file=$routes/$slug.conf
backup=$(mktemp "$routes/.backup.XXXXXXXX")
trap 'rm -f -- "$backup"' EXIT
old=0
if [[ -f $file ]]; then
    old=1
    cp "$file" "$backup"
fi
if [[ $action == set ]]; then
    printf '%s.%s %s;\n' "$slug" "$domain" "$port" > "$file"
else
    rm -f -- "$file"
fi
if ! /usr/sbin/nginx -t || ! /usr/bin/systemctl reload nginx; then
    if (( old )); then mv -T "$backup" "$file"; else rm -f -- "$file"; fi
    exit 1
fi
