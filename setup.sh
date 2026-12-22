#!/usr/bin/env bash
# Writes .env for a new wp-sandbox install. Asks a few questions, generates the
# secrets, and picks the compose files for the ingress mode. Every question can
# be answered ahead of time with an environment variable of the same name, e.g.
#   BASE_DOMAIN=sandbox.example.com INGRESS=direct ./setup.sh
set -euo pipefail
cd "$(dirname "$0")"

if [[ -e .env ]]; then
  echo ".env already exists; not touching it. Move it aside to start over." >&2
  exit 1
fi

ask() { # ask VAR "question" "default"
  local var=$1 q=$2 def=${3:-} ans
  if [[ -n ${!var:-} ]]; then return; fi
  if [[ -t 0 ]]; then
    read -r -p "$q${def:+ [$def]}: " ans
    printf -v "$var" '%s' "${ans:-$def}"
  else
    printf -v "$var" '%s' "$def"
  fi
}

rand_hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }

command -v docker >/dev/null || { echo "Docker is required: https://docs.docker.com/engine/install/" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 is required (docker compose ...)." >&2; exit 1; }

cat <<'EOF'
wp-sandbox setup

Sites will live at https://<slug>.<BASE_DOMAIN>. Point BASE_DOMAIN and
*.BASE_DOMAIN at this server in DNS before starting it.

Ingress modes:
  direct    Traefik takes ports 80 and 443 and gets a certificate per site. Simplest.
  wildcard  One *.BASE_DOMAIN certificate over DNS; needs a DNS provider API token.
            No per-site certificates, no Let's Encrypt rate limits.
  proxy     You already run a reverse proxy (Caddy, nginx, NPM, Traefik) that
            terminates TLS for *.BASE_DOMAIN; wp-sandbox speaks plain http behind it.
EOF

ask BASE_DOMAIN "Base domain for sites (e.g. sandbox.example.com)" ""
[[ $BASE_DOMAIN =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] || { echo "That doesn't look like a domain: '$BASE_DOMAIN'" >&2; exit 1; }
ask INGRESS "Ingress mode: direct, wildcard or proxy" "direct"
case $INGRESS in direct|wildcard|proxy) ;; *) echo "Unknown mode '$INGRESS'." >&2; exit 1 ;; esac

echo
echo "Only addresses you list can open the sites (IPs, CIDR ranges or hostnames, comma"
echo "separated; add servers that must reach them). Old WordPress versions are hacked"
echo "within minutes of going public, so don't use * (everyone) lightly."
ssh_ip=${SSH_CLIENT:-}; ssh_ip=${ssh_ip%% *}
ask ALLOWED_VISITORS "Allowed visitors" "$ssh_ip"
[[ -n $ALLOWED_VISITORS ]] || echo "None listed: nobody can open sites until you set ALLOWED_VISITORS in .env."

DOCKER_GID=${DOCKER_GID:-$(getent group docker 2>/dev/null | cut -d: -f3 || true)}
if [[ -z $DOCKER_GID ]]; then
  DOCKER_GID=$(stat -c %g /var/run/docker.sock 2>/dev/null || stat -f %g /var/run/docker.sock)
fi

compose_file=compose.yaml
extra=""
case $INGRESS in
  direct)
    compose_file=compose.yaml:compose.direct.yaml
    ask ACME_EMAIL "Email for Let's Encrypt (optional)" ""
    extra+="ACME_EMAIL=$ACME_EMAIL"$'\n'
    mcp_publish=127.0.0.1:8102
    mcp_url="https://$BASE_DOMAIN/mcp"
    ;;
  wildcard)
    compose_file=compose.yaml:compose.wildcard.yaml
    ask DNS_PROVIDER "DNS provider (lego name, e.g. cloudflare, route53, digitalocean)" "cloudflare"
    ask ACME_EMAIL "Email for Let's Encrypt (optional)" ""
    extra+="DNS_PROVIDER=$DNS_PROVIDER"$'\n'"ACME_EMAIL=$ACME_EMAIL"$'\n'
    mcp_publish=127.0.0.1:8102
    mcp_url="https://$BASE_DOMAIN/mcp"
    if [[ ! -e dns.env ]]; then
      umask 077
      printf '# API credentials for DNS_PROVIDER=%s. Variable names: https://go-acme.github.io/lego/dns/%s/\n' "$DNS_PROVIDER" "$DNS_PROVIDER" > dns.env
      [[ $DNS_PROVIDER == cloudflare ]] && echo 'CF_DNS_API_TOKEN=' >> dns.env
    fi
    ;;
  proxy)
    ask HTTP_PUBLISH "Where Traefik listens for your proxy (port, or ip:port)" "8080"
    ask MCP_PUBLISH "Where the manager listens (ip:port your Claude machine can reach)" "127.0.0.1:8102"
    ask UPLOAD_URL_BASE "The manager's URL as your Claude machine sees it" "http://${MCP_PUBLISH}"
    extra+="HTTP_PUBLISH=$HTTP_PUBLISH"$'\n'"UPLOAD_URL_BASE=$UPLOAD_URL_BASE"$'\n'
    mcp_publish=$MCP_PUBLISH
    mcp_url="${UPLOAD_URL_BASE%/}/mcp"
    ;;
esac

umask 077
cat > .env <<EOF
# Written by setup.sh on $(date -u +%Y-%m-%d). See .env.example for every setting.
COMPOSE_FILE=$compose_file
INGRESS=$INGRESS
BASE_DOMAIN=$BASE_DOMAIN
# Who may open sites: IPs, CIDR ranges, hostnames. Everyone else gets a 403.
ALLOWED_VISITORS=$ALLOWED_VISITORS
${extra}MCP_PUBLISH=$mcp_publish
DOCKER_GID=$DOCKER_GID

# Secrets. The MCP token is what Claude sends as "Authorization: Bearer ...".
MCP_TOKEN=$(rand_hex 32)
DB_ROOT_PASSWORD=$(rand_hex 24)

DEFAULT_TTL_HOURS=72
MAX_SITES=15
EOF

echo
echo "Wrote .env (mode 600)."
[[ $INGRESS == wildcard ]] && echo "Fill in your DNS provider's API credentials in dns.env before starting."
cat <<EOF

Next:
  docker compose up -d
  MCP server: $mcp_url
  Token:      grep ^MCP_TOKEN= .env | cut -d= -f2-

Add it to Claude Code:
  claude mcp add --transport http wp-sandbox $mcp_url --header "Authorization: Bearer \$(grep ^MCP_TOKEN= .env | cut -d= -f2-)"
EOF
