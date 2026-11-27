#!/usr/bin/env bash
# shellcheck shell=bash
# Variables and helpers are initialized by install.sh.
# shellcheck disable=SC2154

if ! id holonet >/dev/null 2>&1; then
    useradd --system --create-home --home-dir /var/lib/holonet --shell /usr/sbin/nologin holonet
fi
chown root:root /var/lib/holonet
chmod 0755 /var/lib/holonet
install -d -m 0755 /var/lib/holonet/routes
install -d -o holonet -g holonet -m 0700 /var/lib/holonet/builds /var/lib/holonet/bun-cache

bun_version=1.3.11
if [[ ! -x /usr/local/bin/bun || $(/usr/local/bin/bun --version) != "$bun_version" ]]; then
    bun_download=$(mktemp -d)
    curl --fail --silent --show-error --location \
        "https://github.com/oven-sh/bun/releases/download/bun-v$bun_version/bun-linux-x64.zip" \
        --output "$bun_download/bun.zip"
    unzip -q "$bun_download/bun.zip" -d "$bun_download"
    install -m 0755 "$bun_download/bun-linux-x64/bun" /usr/local/bin/bun
    rm -rf -- "$bun_download"
fi

install -m 0755 "$directory/holonet-route.sh" /usr/local/sbin/holonet-route
printf '%s\n' "$APPS_DOMAIN" > /var/lib/holonet/routes/domain
printf '%s\n' 'holonet ALL=(root) NOPASSWD: /usr/local/sbin/holonet-route' > "$state/holonet.sudo"
visudo -cf "$state/holonet.sudo"
install -m 0440 "$state/holonet.sudo" /etc/sudoers.d/holonet-route
install -m 0644 "$directory/holonet.service" /etc/systemd/system/holonet.service
systemctl daemon-reload

chown -hR holonet:holonet "$release"
for component in client server; do
    (
        cd "$release/$component" || exit
        umask 022
        runuser -u holonet -- env BUN_INSTALL_CACHE_DIR=/var/lib/holonet/bun-cache /usr/local/bin/bun install --frozen-lockfile
        if [[ $component == client ]]; then
            runuser -u holonet -- env VITE_API_URL= /usr/local/bin/bun --bun run build
        fi
    )
done

cat > "$release/.deploy.env" <<EOF
PG_PASSWORD=$PG_PASSWORD
EOF
compose "$release" up --detach --wait --wait-timeout 180
init_database holonet "$release/server/schema.sql"

cat > "$release/holonet.env" <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
BASE_URL=https://$APP_HOST
CORS_ORIGIN=https://$APP_HOST
GITHUB_CALLBACK_URL=https://$APP_HOST/api/auth/github/callback
GITHUB_CLIENT_ID=$GITHUB_CLIENT_ID
GITHUB_CLIENT_SECRET=$GITHUB_CLIENT_SECRET
PG_CONNECTION_STRING=postgresql://holonet:$PG_PASSWORD@127.0.0.1:5544/holonet
PG_SSL=false
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
JWT_SECRET=$JWT_SECRET
SESSION_SECRET=$SESSION_SECRET
ENCRYPTION_KEY=$ENCRYPTION_KEY
WEBHOOK_SECRET=$WEBHOOK_SECRET
HOLONET_DOMAIN=$APPS_DOMAIN
HOLONET_ROUTE_HELPER=/usr/local/sbin/holonet-route
BUN_INSTALL_CACHE_DIR=/var/lib/holonet/bun-cache
BUILDS_DIR=/var/lib/holonet/builds
EOF
# The checked-out code is writable by the build user only until dependencies and assets are built.
chown -hR root:root "$release"
ln -sfnT "$release" "$app_dir/current"
systemctl enable holonet
if ! systemctl restart holonet || ! (
    wait_http http://127.0.0.1:3000/health &&
    wait_http http://127.0.0.1:3000/
); then
    if [[ -d $previous ]]; then
        ln -sfnT "$previous" "$app_dir/current"
        systemctl restart holonet
    fi
    fail 'Holonet startup failed. Check journalctl -u holonet.'
fi
