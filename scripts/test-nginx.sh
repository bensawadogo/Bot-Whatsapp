#!/usr/bin/env bash
# =============================================================================
# AfriBot — test réel de nginx/nginx.conf avec Docker (aucun service requis).
#
#   pnpm run test:nginx
#
# Démarre un VRAI nginx avec la config du dépôt, des faux backends (afribot,
# evolution, chatwoot, n8n) et un certificat auto-signé, puis vérifie :
#   1. la syntaxe (nginx -t) ;
#   2. /evolution/ et /n8n/ (admin) refusés (403) pour une IP non autorisée ;
#   3. ces mêmes routes OUVERTES quand l'IP est dans admin-allowlist.conf ;
#   4. les routes publiques (webhook Meta, webhooks n8n/paiement, API, Chatwoot)
#      joignables SANS allowlist, avec la bonne réécriture de chemin.
# Code retour 0 = tout est conforme.
# =============================================================================
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
NET="afribot-nginx-test-$$"
FAILS=0

# Chemin utilisable par `docker -v` (Git Bash sous Windows : chemin natif)
native() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else echo "$1"; fi; }

cleanup() {
  docker rm -f "${NET}-backend" "${NET}-proxy" >/dev/null 2>&1
  docker network rm "$NET" >/dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT

check() { # check "description" "attendu" "obtenu"
  if [ "$2" = "$3" ]; then printf '  \033[32mOK\033[0m   %s\n' "$1"; else printf '  \033[31mFAIL\033[0m %s (attendu %s, obtenu %s)\n' "$1" "$2" "$3"; FAILS=$((FAILS + 1)); fi
}
contains() { # contains "description" "sous-chaîne" "texte"
  case "$3" in *"$2"*) printf '  \033[32mOK\033[0m   %s\n' "$1" ;; *) printf '  \033[31mFAIL\033[0m %s (« %s » absent de : %s)\n' "$1" "$2" "$3"; FAILS=$((FAILS + 1)) ;; esac
}

mkdir -p "$WORK/ssl"
docker run --rm -v "$(native "$WORK/ssl"):/out" alpine sh -c \
  'apk add -q openssl >/dev/null 2>&1 && openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -keyout /out/privkey.pem -out /out/fullchain.pem 2>/dev/null' || { echo "Docker indisponible"; exit 2; }

cat > "$WORK/backend.conf" <<'EOF'
events {}
http {
  map $server_port $svc { 3001 afribot; 8080 evolution; 3000 chatwoot; 5678 n8n; }
  server { listen 3001; listen 8080; listen 3000; listen 5678;
    location / { default_type text/plain; return 200 "svc=$svc uri=$request_uri\n"; } } }
EOF

docker network create "$NET" >/dev/null
docker run -d --name "${NET}-backend" --network "$NET" \
  --network-alias afribot_app --network-alias afribot_evolution \
  --network-alias afribot_chatwoot --network-alias afribot_n8n \
  -v "$(native "$WORK/backend.conf"):/etc/nginx/nginx.conf:ro" nginx:alpine >/dev/null

start_proxy() { # start_proxy <fichier allowlist>
  docker rm -f "${NET}-proxy" >/dev/null 2>&1
  docker run -d --name "${NET}-proxy" --network "$NET" -p 127.0.0.1::443 \
    -v "$(native "$ROOT/nginx/nginx.conf"):/etc/nginx/nginx.conf:ro" \
    -v "$(native "$1"):/etc/nginx/admin-allowlist.conf:ro" \
    -v "$(native "$WORK/ssl"):/etc/nginx/ssl:ro" nginx:alpine >/dev/null
  sleep 3
  PORT="$(docker port "${NET}-proxy" 443/tcp | head -1 | sed 's/.*://')"
}
get() { curl -sk -o "$WORK/body" -w '%{http_code}' "https://127.0.0.1:${PORT}$1"; }
body() { tr -d '\r' < "$WORK/body" | head -c 120; }

echo "== 1. Syntaxe"
OUT="$(docker run --rm --network "$NET" \
  -v "$(native "$ROOT/nginx/nginx.conf"):/etc/nginx/nginx.conf:ro" \
  -v "$(native "$ROOT/nginx/admin-allowlist.conf"):/etc/nginx/admin-allowlist.conf:ro" \
  -v "$(native "$WORK/ssl"):/etc/nginx/ssl:ro" nginx:alpine nginx -t 2>&1)"
contains "nginx -t" "test is successful" "$OUT"

echo "== 2. Allowlist par défaut (fail closed) : IP inconnue"
start_proxy "$ROOT/nginx/admin-allowlist.conf"
check "/evolution/manager refusé" 403 "$(get /evolution/manager)"
check "/n8n/editor refusé" 403 "$(get /n8n/editor)"
check "/evolution/webhook/meta public" 200 "$(get /evolution/webhook/meta)"; contains "  → chemin réécrit vers evolution" "svc=evolution uri=/webhook/meta" "$(body)"
check "/n8n/webhook/x public" 200 "$(get /n8n/webhook/x)"; contains "  → chemin réécrit vers n8n" "svc=n8n uri=/webhook/x" "$(body)"
check "/chatwoot/inbox public" 200 "$(get /chatwoot/inbox)"; contains "  → préfixe retiré" "svc=chatwoot uri=/inbox" "$(body)"
check "/api/health" 200 "$(get /api/health)"; contains "  → vers afribot" "svc=afribot" "$(body)"
check "/webhook/payment" 200 "$(get /webhook/payment)"

echo "== 3. IP ajoutée à l'allowlist"
SRC="$(docker logs "${NET}-proxy" 2>&1 | grep -oE '^[0-9.]+' | tail -1)"
[ -n "$SRC" ] || { echo "  FAIL IP source introuvable dans les logs nginx"; FAILS=$((FAILS + 1)); }
printf 'allow %s;\ndeny all;\n' "$SRC" > "$WORK/allow-me.conf"
start_proxy "$WORK/allow-me.conf"
check "/evolution/manager autorisé" 200 "$(get /evolution/manager)"; contains "  → chemin réécrit" "svc=evolution uri=/manager" "$(body)"
check "/n8n/editor autorisé" 200 "$(get /n8n/editor)"

echo
if [ "$FAILS" -eq 0 ]; then printf '\033[32mnginx : TOUT EST CONFORME\033[0m\n'; exit 0; fi
printf '\033[31mnginx : %s échec(s)\033[0m\n' "$FAILS"; exit 1
