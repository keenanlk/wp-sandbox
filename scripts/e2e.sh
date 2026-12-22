#!/usr/bin/env bash
# End-to-end check of a fresh install in INGRESS=direct, for a disposable
# machine (CI): takes ports 80/443 and creates and deletes a site. Certificates
# can't be issued there, so Traefik's self-signed one is accepted.
set -euo pipefail
cd "$(dirname "$0")/.."

host_ip=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
BASE_DOMAIN=sandbox.example.com INGRESS=direct ALLOWED_VISITORS=$host_ip ./setup.sh >/dev/null
echo "WP_SANDBOX_IMAGE=wp-sandbox:e2e" >> .env
docker build -q -t wp-sandbox:e2e . >/dev/null
docker compose up -d --wait --quiet-pull
token=$(grep ^MCP_TOKEN= .env | cut -d= -f2-)

tool() { # tool NAME JSON_ARGS -> the tool's text result
  curl -sS -m 300 http://127.0.0.1:8102/mcp -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}" | jq -r '.result.content[0].text'
}
fails=0
check() { if [[ $2 == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1: got '$2', want '$3'"; fails=$((fails + 1)); fi; }
status() { local at=$1 slug=$2; shift 2; curl -ks -m 20 -o /dev/null -w '%{http_code}' --resolve "$slug.sandbox.example.com:443:$at" "$@" "https://$slug.sandbox.example.com/" || true; }
inside() { docker exec wps-one php -r "\$s=@fsockopen('$1',$2,\$e,\$m,4); echo \$s?'open':'blocked';"; }

tool create_site '{"slug":"one","wp_version":"6.5","environment_type":"production"}' | jq -r .site.status
tool create_site '{"slug":"two"}' | jq -r .site.status
two=$(docker inspect wps-two --format '{{(index .NetworkSettings.Networks "wp-sandbox-sites").IPAddress}}')

check 'listed visitor gets the site' "$(status "$host_ip" one)" 200
check 'unlisted visitor is refused' "$(status 127.0.0.1 one)" 403
check 'forged X-Forwarded-For is refused' "$(status 127.0.0.1 one -H "X-Forwarded-For: $host_ip")" 403
check 'forged X-Forwarded-Host is refused' "$(status 127.0.0.1 one -H 'X-Forwarded-Host: sandbox.example.com')" 403
check 'site reaches the internet' "$(inside api.wordpress.org 443)" open
check 'site reaches its database' "$(inside mariadb 3306)" open
check 'site cannot reach the host (ssh)' "$(inside "$host_ip" 22)" blocked
check 'site cannot reach the host (gateway)' "$(inside 10.213.77.1 22)" blocked
check 'site cannot reach another site' "$(inside "$two" 80)" blocked
check 'site cannot reach another site through Traefik' \
  "$(docker exec wps-one curl -ks -m 10 -o /dev/null -w '%{http_code}' --resolve two.sandbox.example.com:443:10.213.77.2 https://two.sandbox.example.com/ || true)" 403
check 'site cannot reach cloud metadata' "$(inside 169.254.169.254 80)" blocked
check 'site can call its own URL (WP-Cron)' \
  "$(docker exec wps-one curl -ks -m 10 -o /dev/null -w '%{http_code}' https://one.sandbox.example.com/wp-cron.php || true)" 200
tool wp_cli '{"slug":"one","args":["eval","foreach([4,0] as $v){$c=curl_init(home_url(\"/\"));curl_setopt_array($c,[CURLOPT_RETURNTRANSFER=>1,CURLOPT_TIMEOUT=>20,CURLOPT_SSL_VERIFYPEER=>0,CURLOPT_SSL_VERIFYHOST=>0,CURLOPT_IPRESOLVE=>$v?CURL_IPRESOLVE_V4:0]);curl_exec($c);$i=curl_getinfo($c);printf(\"DIAG v%d code %d dns %.2f conn %.2f tls %.2f total %.2f %s; \",$v,$i[\"http_code\"],$i[\"namelookup_time\"],$i[\"connect_time\"],$i[\"appconnect_time\"],$i[\"total_time\"],curl_error($c));}"]}'
check 'wp-cli can call its own site' "$(tool wp_cli '{"slug":"one","args":["cron","test"]}' | jq -r '"\(.exitCode) \(.output)"')" '0 Success: WP-Cron spawning is working as expected.'
check 'named version is pinned' "$(tool wp_cli '{"slug":"one","args":["config","get","WP_AUTO_UPDATE_CORE"]}' | jq -r .exitCode)" 0
check 'version is the one asked for' "$(tool wp_cli '{"slug":"one","args":["core","version"]}' | jq -r .output)" 6.5
check 'environment type' "$(tool wp_cli '{"slug":"one","args":["eval","echo wp_get_environment_type();"]}' | jq -r .output)" production
docker restart -t 2 wp-sandbox-firewall >/dev/null
check 'rules survive a firewall restart' "$(inside "$host_ip" 22)" blocked
tool delete_site '{"slug":"one"}' >/dev/null; tool delete_site '{"slug":"two"}' >/dev/null
check 'sites are gone' "$(docker ps -aq --filter label=wp-sandbox.managed=true | wc -l)" 0
[[ $fails == 0 ]] || { docker compose logs --tail 40; exit 1; }
