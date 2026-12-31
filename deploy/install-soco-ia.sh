#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# BUG-008 — Installation de l'assistant Soco sur le VPS.
#
# Le SDK IA (z-ai-web-dev-sdk) ne lit AUCUNE variable d'environnement : il
# exige un fichier .z-ai-config {"baseUrl": "...", "apiKey": "..."}.
# L'application génère désormais ce fichier AUTOMATIQUEMENT au premier appel
# si ZAI_BASE_URL et ZAI_API_KEY sont présents dans le .env (src/lib/zai-config.ts).
#
# Ce script ajoute proprement ces deux variables au .env de production puis
# redémarre le service web. Il peut aussi déposer directement le fichier
# /etc/.z-ai-config (mode fichier) si vous préférez ne pas passer par .env.
#
# Usage (sur le VPS, en root) :
#   bash deploy/install-soco-ia.sh <ZAI_BASE_URL> <ZAI_API_KEY> [--file]
# Exemple :
#   bash deploy/install-soco-ia.sh "https://api.z.ai/api/v1" "sk-xxxx" --file
#
# Redémarrage seul (variables déjà en place) :
#   bash deploy/install-soco-ia.sh --restart
#
# Après installation, vérifiez :
#   curl -s https://socline.oquitogo.com/api/support/chat \
#     -H 'Content-Type: application/json' \
#     -d '{"messages":[{"role":"user","content":"Bonjour"}]}' | head -c 300
#   → doit renvoyer {"reply":"…"} et non {"error":"…","notConfigured":true}
# ---------------------------------------------------------------------------
set -euo pipefail

APP_DIR="/opt/socline"
ENV_FILE="${APP_DIR}/.env"
SERVICE="socline-web"

c_ok()   { echo -e "\033[32m✅ $1\033[0m"; }
c_info() { echo -e "\033[36mℹ️  $1\033[0m"; }
c_err()  { echo -e "\033[31m❌ $1\033[0m" >&2; }

restart_service() {
  if systemctl is-active --quiet "${SERVICE}" 2>/dev/null; then
    systemctl restart "${SERVICE}"
    c_ok "service ${SERVICE} redémarré"
  elif command -v pm2 >/dev/null 2>&1 && pm2 describe socline-web >/dev/null 2>&1; then
    pm2 restart socline-web
    c_ok "process pm2 socline-web redémarré"
  else
    c_err "service ${SERVICE} introuvable (systemd/pm2) — redémarrez manuellement."
    exit 1
  fi
}

[[ $EUID -eq 0 ]] || { c_err "à exécuter en root (sudo)."; exit 1; }
[[ -f "${ENV_FILE}" ]] || { c_err "${ENV_FILE} introuvable — l'app est-elle installée ?"; exit 1; }

# Mode redémarrage seul
if [[ "${1:-}" == "--restart" ]]; then
  restart_service
  exit 0
fi

BASE_URL="${1:-}"
API_KEY="${2:-}"
MODE="${3:-}"

[[ -n "${BASE_URL}" && -n "${API_KEY}" ]] || {
  c_err "Usage : $0 <ZAI_BASE_URL> <ZAI_API_KEY> [--file]  |  $0 --restart"
  exit 1
}

# Ajout/remplacement idempotent dans le .env
set_env_var() {
  local key="$1" value="$2"
  if grep -q "^${key}=" "${ENV_FILE}"; then
    sed -i "s|^${key}=.*|${key}=\"${value}\"|" "${ENV_FILE}"
  else
    echo "${key}=\"${value}\"" >> "${ENV_FILE}"
  fi
}

if [[ "${MODE}" == "--file" ]]; then
  # Mode fichier : /etc/.z-ai-config (prioritaire pour le SDK, hors app)
  umask 077
  printf '{"baseUrl": "%s", "apiKey": "%s"}\n' "${BASE_URL}" "${API_KEY}" > /etc/.z-ai-config
  c_ok "/etc/.z-ai-config déposé (permissions 600)"
else
  # Mode .env : l'app génère .z-ai-config elle-même au premier appel
  set_env_var "ZAI_BASE_URL" "${BASE_URL}"
  set_env_var "ZAI_API_KEY" "${API_KEY}"
  c_ok "ZAI_BASE_URL + ZAI_API_KEY enregistrés dans ${ENV_FILE}"
  c_info "L'app générera ${APP_DIR}/.z-ai-config au premier appel de l'assistant."
fi

restart_service
sleep 3
c_info "Vérification (5 s)…"
if curl -sf -m 10 "http://127.0.0.1:3100/api/support/chat" \
     -H 'Content-Type: application/json' \
     -d '{"messages":[{"role":"user","content":"Bonjour"}]}' | grep -q '"reply"'; then
  c_ok "Soco répond — assistant rétabli 🎉"
else
  c_warn() { echo -e "\033[33m⚠️  $1\033[0m"; }
  c_warn "pas encore de « reply » — consultez les logs : journalctl -u ${SERVICE} -n 50"
  c_warn "(le premier appel génère le fichier de config ; réessayez une fois.)"
fi
