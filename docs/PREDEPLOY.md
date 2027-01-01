# Procédure de pré-déploiement — campagne de corrections 2026-12

Ce document encadre la mise en production des commits `5048331 → HEAD`
(registre comptable, auth, commandes, Soco, Chariow, contenus administrables).
**Aucun déploiement sans sauvegarde ni validation préalable** (exigence n°3
du rapport de campagne).

## 0. Prérequis constatés

- Le projet fonctionne en **`prisma db push`** (pas de dossier `prisma/migrations`) :
  le schéma est appliqué directement par `deploy.sh --update`. Chaque déploiement
  peut donc faire évoluer le schéma SQLite → **sauvegarde obligatoire avant**.
- Nouvelles tables : `provider_ledger_entries`, `station_withdrawals`,
  `content_slides`. Nouvelles colonnes : `stations` (financier), `orders`
  (`deliveryMode`, `pickupFee`, `keysHandedAt`, `stationReceivedAt`),
  `wallet_transactions` (`checkoutUrl`, `providerSaleId`).
  `db push` les ajoute **sans perte de données** (colonnes additives).
- Les soldes existants (YTRDR inclus) ne sont **pas rétro-écrits** : les
  nouvelles opérations passent par le registre ; l'audit (§3) rapproche l'existant.

## 1. Sauvegarde (OBLIGATOIRE)

```bash
cd /opt/socline
sudo bash deploy/backup-restore.sh backup    # sqlite3 .backup + integrity_check + sha256
```

## 2. Déploiement

```bash
sudo git fetch origin
sudo git reset --hard origin/main
sudo bash deploy/deploy.sh --update          # db push automatique + build + restart
```

Vérifications immédiates :

```bash
curl -s https://socline.oquitogo.com/api/operators        # 200 → app en ligne
sudo journalctl -u socline-web -n 30 --no-pager           # pas d'erreur au démarrage
```

## 3. Audit financier post-déploiement (OBLIGATOIRE — BUG-007)

```bash
cd /opt/socline
bun run scripts/audit-finances.ts            # LECTURE SEULE — aucun solde modifié
```

- Le rapport liste chaque laveur/station : gains stockés vs rapprochés
  (prestations, retraits, règlements, compensations) + cohérence du registre.
- **Le cas YTRDR est mis en avant automatiquement** avec son rapprochement détaillé.
- NE JAMAIS modifier un solde à la main. Si un écart est confirmé après revue :

```bash
bun run scripts/audit-finances.ts --apply --washer=<téléphone-du-compte>
```

  → écrit UNE entrée `CORRECTION` tracée dans le registre (jamais silencieuse),
  puis re-auditer pour confirmer. Un seul compte ciblé par commande.

## 4. Rétablir l'assistant Soco (BUG-008)

Le SDK IA exige un fichier `.z-ai-config` — absent du VPS, il faisait échouer
chaque appel. L'app le **génère maintenant** depuis le `.env` :

```bash
sudo bash deploy/install-soco-ia.sh "https://<votre-base-url>" "<votre-clé-api>"
# ou mode fichier : … --file   |   redémarrer seulement : … --restart
```

Vérification : `curl -s https://socline.oquitogo.com/api/support/chat -H
'Content-Type: application/json' -d '{"messages":[{"role":"user","content":"Bonjour"}]}'`
→ doit renvoyer `"reply"`, pas `"notConfigured"`.

## 5. Configurer Chariow (EVOL-007 — « Prix libre ») — panneau admin

Plus → Système de Paiement → **Chariow** : configuration minimale, adaptée au
produit « Rechargement portefeuille Socline » configuré en **Prix libre** sur
Chariow (l'API de checkout ne transmet pas de montant pour ces produits —
vérifié sur la spec OpenAPI officielle : le client paie sur la page produit).

1. **URL publique du produit** (page Chariow où le client saisit et règle son montant).
2. **Clé API** `sk_…` (vérification serveur des ventes — GET /v1/sales).
3. **Secret Pulse** `whsec_…` (signature du webhook `successful.sale`).
4. **Limites min/max** du montant libre (défaut 500 – 500 000 XOF).
5. Dans le produit Chariow, régler l'**URL de redirection** (après achat) sur
   `https://socline.oquitogo.com/?chariow=return`.

Le portefeuille est crédité du montant **réellement payé** après confirmation
du webhook signé (HMAC-SHA256) + double contrôle serveur — jamais au retour
du navigateur. Tant que ce n'est pas configuré, Chariow apparaît « Non
configuré » et l'ancien système reste utilisable.

## 6. Retour arrière (rollback)

### a) Application seule (bug applicatif, schéma inchangé)

```bash
cd /opt/socline
sudo git reset --hard <commit-précédent>     # ex. a7840b7^
sudo bash deploy/deploy.sh --update
```

### b) Base + application (données corrompues / schéma en échec)

```bash
sudo bash deploy/backup-restore.sh list
sudo bash deploy/backup-restore.sh restore <fichier>   # confirmation demandée
sudo git reset --hard <commit-précédent>
sudo bash deploy/deploy.sh --update
```

> ⚠️ Le schéma des nouveaux commits est ADDITIF : un rollback applicatif
> sans restauration de base est sûr (l'app précédente ignore les tables
> nouvelles). La restauration de base n'est nécessaire qu'en cas de
> corruption avérée.

## 7. Tests de non-régression sur l'environnement de test

À rejouer en local avant CHAQUE déploiement (serveur `bunx next dev -p 3000`) :

```bash
bun run test-ledger.ts        # BUG-006/007 : registre, YTRDR, anti-doublon
bun run test-campagne2.ts     # BUG-004/005/009/010, ÉVOL-002/003/004/005, gardes Chariow
bun run test-refunds.ts       # Règle 2026-12 : remboursements (espèces jamais remboursées,
                              # validation admin obligatoire, anti-double)
bun run test-chariow.ts       # EVOL-007 : Chariow « Prix libre » (limites, webhook signé,
                              # rapprochement, anti-double, pulses de test)
bun run test-paiements.ts     # BUG-014 : moyens de paiement multiples (activation,
                              # désactivation, indisponibilité, crédit par fournisseur)
                              # + CRUD bannières publicitaires
bun run scripts/audit-finances.ts   # rapprochement (lecture seule)
```

Critère de succès : `🎉 TOUS LES TESTS PASSENT` sur les cinq suites, 0 anomalie
inattendue à l'audit (le compte démo « Laveur Test » du seed — 20 000 XOF
fictifs — est signalé « données de démonstration » : c'est attendu).
