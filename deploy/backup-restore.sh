#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Sauvegarde / restauration de la base de production (pré-déploiement).
#
# Le projet fonctionne en `prisma db push` (PAS de migrations versionnées) :
# chaque déploiement peut modifier le schéma SQLite. Une sauvegarde AVANT
# `deploy.sh --update` est donc OBLIGATOIRE (exigence n°3 du rapport :
# vérifier chaque correction avant déploiement, et pouvoir revenir arrière).
#
# Usage (sur le VPS, en root) :
#   bash deploy/backup-restore.sh backup            # avant CHAQUE déploiement
#   bash deploy/backup-restore.sh list              # voir les sauvegardes
#   bash deploy/backup-restore.sh restore <fichier> # retour arrière BDD
#
# La sauvegarde utilise sqlite3 .backup (copie cohérente même si l'app
# tourne) + vérification d'intégrité (PRAGMA integrity_check) + sha256.
# ---------------------------------------------------------------------------
set -euo pipefail

APP_DIR="/opt/socline"
DB_FILE="${APP_DIR}/db/custom.db"
BACKUP_DIR="${APP_DIR}/db/backups"
SERVICE="socline-web"
KEEP=10 # rétention : 10 dernières sauvegardes

c_ok()   { echo -e "\033[32m✅ $1\033[0m"; }
c_info() { echo -e "\033[36mℹ️  $1\033[0m"; }
c_err()  { echo -e "\033[31m❌ $1\033[0m" >&2; }

[[ $EUID -eq 0 ]] || { c_err "à exécuter en root (sudo)."; exit 1; }

cmd="${1:-}"
case "${cmd}" in
  backup)
    [[ -f "${DB_FILE}" ]] || { c_err "Base introuvable : ${DB_FILE}"; exit 1; }
    mkdir -p "${BACKUP_DIR}"
    STAMP="$(date +%Y%m%d-%H%M%S)"
    DEST="${BACKUP_DIR}/socline-${STAMP}.db"

    if command -v sqlite3 >/dev/null 2>&1; then
      # Copie cohérente (WAL inclus) même pendant l'activité de l'app.
      sqlite3 "${DB_FILE}" ".backup '${DEST}'"
    else
      # Repli : arrêt bref du service pour une copie fichier sûre.
      c_info "sqlite3 absent — arrêt bref du service pour copie sûre."
      systemctl stop "${SERVICE}" 2>/dev/null || true
      cp "${DB_FILE}" "${DEST}"
      systemctl start "${SERVICE}" 2>/dev/null || true
    fi

    # Intégrité de la sauvegarde
    if command -v sqlite3 >/dev/null 2>&1; then
      CHECK="$(sqlite3 "${DEST}" 'PRAGMA integrity_check;' 2>&1)"
      [[ "${CHECK}" == "ok" ]] || { c_err "Sauvegarde incohérente (${CHECK}) — supprimez-la et réessayez."; exit 1; }
    fi

    sha256sum "${DEST}" > "${DEST}.sha256"
    c_ok "Sauvegarde : ${DEST}"
    c_info "Empreinte : $(cut -d' ' -f1 "${DEST}.sha256" | head -c 16)…"

    # Rétention
    ls -1t "${BACKUP_DIR}"/socline-*.db 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
      rm -f "${old}" "${old}.sha256"
      c_info "Ancienne sauvegarde supprimée : $(basename "${old}")"
    done
    ;;

  list)
    ls -1t "${BACKUP_DIR}"/socline-*.db 2>/dev/null | head -20 || echo "(aucune sauvegarde)"
    ;;

  restore)
    SRC="${2:-}"
    [[ -n "${SRC}" ]] || { c_err "Usage : $0 restore <fichier-ou-date>"; exit 1; }
    # Accepte une date seule (ex. 20261231-104500)
    [[ -f "${SRC}" ]] || SRC="${BACKUP_DIR}/socline-${SRC}.db"
    [[ -f "${SRC}" ]] || { c_err "Fichier introuvable : ${SRC}"; exit 1; }

    # Vérification d'empreinte si présente
    if [[ -f "${SRC}.sha256" ]] && command -v sha256sum >/dev/null 2>&1; then
      ( cd "$(dirname "${SRC}")" && sha256sum -c "$(basename "${SRC}.sha256")" ) \
        || { c_err "Empreinte incorrecte — sauvegarde corrompue, restauration refusée."; exit 1; }
      c_ok "Empreinte vérifiée."
    fi
    if command -v sqlite3 >/dev/null 2>&1; then
      CHECK="$(sqlite3 "${SRC}" 'PRAGMA integrity_check;' 2>&1)"
      [[ "${CHECK}" == "ok" ]] || { c_err "Sauvegarde incohérente (${CHECK})."; exit 1; }
    fi

    echo -e "\033[33m⚠️  La base actuelle sera REMPLACÉE par $(basename "${SRC}").\033[0m"
    read -r -p "Tapez RESTAURER pour confirmer : " confirm
    [[ "${confirm}" == "RESTAURER" ]] || { c_info "Annulé."; exit 0; }

    systemctl stop "${SERVICE}" 2>/dev/null || pm2 stop socline-web 2>/dev/null || true
    cp "${DB_FILE}" "${DB_FILE}.pre-restore.$(date +%s)" # filet de sécurité
    cp "${SRC}" "${DB_FILE}"
    systemctl start "${SERVICE}" 2>/dev/null || pm2 start socline-web 2>/dev/null || true
    c_ok "Base restaurée depuis $(basename "${SRC}") et service redémarré."
    c_info "Vérifiez : curl -s https://socline.oquitogo.com/api/operators"
    ;;

  *)
    echo "Usage : $0 {backup|list|restore <fichier>}"
    exit 1
    ;;
esac
