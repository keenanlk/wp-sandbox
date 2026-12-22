#!/bin/sh
# Keeps sandbox sites away from everything except the public internet, their
# database and Traefik. Runs in the host's network namespace (see "firewall" in
# compose.yaml) because that is where Docker's own rules live.
#
# A site may be running a WordPress with known holes, so treat it as hostile:
#   - no other site, no host port, no private/LAN/VPN/link-local address
#   - no outgoing mail on port 25
# The sites network also has inter-container traffic turned off, so only the
# ACCEPTs below connect a site to Traefik and MariaDB.
#
# Rules stay in place when this container stops. To remove them by hand, delete
# the jumps to WPSB-OUT (DOCKER-USER) and WPSB-HOST (INPUT), then the chains.
set -eu

BR=${SITE_BRIDGE:?}
TRAEFIK=${TRAEFIK_IP:?}
DB=${DB_IP:?}
rm -f /tmp/ok

# Docker writes its rules with whichever iptables backend the host uses.
IPT=
for candidate in iptables-nft iptables-legacy; do
  if command -v "$candidate" >/dev/null && "$candidate" -w -n -L DOCKER-USER >/dev/null 2>&1; then IPT="$candidate -w"; break; fi
done
if [ -z "$IPT" ]; then
  echo "No DOCKER-USER chain found. wp-sandbox needs Docker's iptables firewall backend; refusing to run sites without isolation." >&2
  sleep 10
  exit 1
fi

chain() { $IPT -N "$1" 2>/dev/null || true; }

build() {
  chain WPSB-OUT
  chain WPSB-HOST
  # Start each rebuild with a DROP so there is no open moment; it is removed last.
  $IPT -I WPSB-OUT 1 -j DROP
  while $IPT -D WPSB-OUT 2 2>/dev/null; do :; done
  $IPT -A WPSB-OUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  $IPT -A WPSB-OUT -o "$BR" -s "$TRAEFIK" -p tcp --dport 80 -j ACCEPT
  $IPT -A WPSB-OUT -o "$BR" -d "$DB" -p tcp --dport 3306 -j ACCEPT
  # A site calling its own URL (wp-cron) when Traefik terminates TLS.
  $IPT -A WPSB-OUT -o "$BR" -d "$TRAEFIK" -p tcp --dport 443 -j ACCEPT
  $IPT -A WPSB-OUT -o "$BR" -j DROP
  $IPT -A WPSB-OUT -p tcp --dport 25 -j DROP
  for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4; do
    $IPT -A WPSB-OUT -d "$net" -j DROP
  done
  $IPT -A WPSB-OUT -j RETURN
  $IPT -D WPSB-OUT 1

  $IPT -I WPSB-HOST 1 -j DROP
  while $IPT -D WPSB-HOST 2 2>/dev/null; do :; done
  $IPT -I WPSB-HOST 1 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
}

# jump CHAIN TARGET: make the jump the first rule, so nothing accepts earlier.
jump() {
  first=$($IPT -S "$1" | grep -m1 '^-A' || true)
  [ "$first" = "-A $1 -i $BR -j $2" ] && return 0
  $IPT -I "$1" 1 -i "$BR" -j "$2"
  # Drop older copies further down.
  while [ "$($IPT -S "$1" | grep -cx -- "-A $1 -i $BR -j $2")" -gt 1 ]; do
    n=$($IPT -S "$1" | grep '^-A' | grep -nx -- "-A $1 -i $BR -j $2" | tail -1 | cut -d: -f1)
    $IPT -D "$1" "$n"
  done
  echo "isolating $BR: $1 -> $2"
}

trap 'exit 0' TERM INT
build
while :; do
  # A host firewall reload can wipe the chains; put everything back.
  $IPT -n -L WPSB-OUT >/dev/null 2>&1 && $IPT -n -L WPSB-HOST >/dev/null 2>&1 || build
  jump DOCKER-USER WPSB-OUT
  jump INPUT WPSB-HOST
  touch /tmp/ok
  sleep 15 & wait $!
done
