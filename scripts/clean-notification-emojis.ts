// ---------------------------------------------------------------------------
// Nettoyage des ANCIENNES lignes en base contenant encore des émojis
// (app SOCLINE — interface « pro, sans pictogrammes »).
//
// Cible les surfaces visibles par les utilisateurs dans leurs historiques :
//   · Notification.title / Notification.message
//   · WalletTransaction.description (historique du portefeuille)
//   · TrackingEvent.message (chronologie de suivi des commandes)
//   · Message.content (chat — messages TEXTE uniquement, jamais le JSON)
//
// Conserve : ✓ (U+2713), les flèches (→), la ponctuation et accents français.
// Supprime : pictogrammes émojis, sélecteurs de variation (FE0F), ZWJ,
// keycaps — puis resserre les espaces et séparateurs orphelins laissés
// par la suppression (« Paiement reçu  — » → « Paiement reçu — »).
//
// Usage (depuis /opt/socline sur le VPS, service arrêté ou en marche) :
//   bun run scripts/clean-notification-emojis.ts            # simulation (dry-run)
//   bun run scripts/clean-notification-emojis.ts --apply    # NETTOIE réellement
// Idempotent : relancer → « 0 ligne(s) modifiée(s) ».
// ---------------------------------------------------------------------------
import { db } from '../src/lib/db';

const APPLY = process.argv.includes('--apply');

// Même table de correspondances que scripts/strip-emojis.ts (code source).
const EMOJI = / ?(?:[\u{1F1E6}-\u{1F1FF}]|[\u{1F300}-\u{1FAFF}]|[\u{2B00}-\u{2BFF}]|[\u{2600}-\u{2712}]|[\u{2714}-\u{27BF}]|[\u{FE0F}]|[\u{200D}]|[\u{20E3}]|[\u{23F0}]|[\u{23F3}]|[\u{231A}]|[\u{231B}]|[\u{2139}]|[\u{2049}]|[\u{203C}])+/gu;

// Nettoie UNE chaîne : retire les pictogrammes, resserre les espaces,
// retire séparateurs/collons orphelins en tête ou en queue. Retourne null
// si la chaîne est inchangée.
function clean(value: string | null | undefined): string | null {
  if (!value) return null;
  const out = value
    .replace(EMOJI, '')
    .replace(/ {2,}/g, ' ')
    .replace(/\s+([·:—-])\s*$/, '')
    .replace(/^\s*([·:—-])\s+/, '')
    .trim();
  return out === value ? null : out;
}

async function main() {
  console.log(APPLY ? '— Application du nettoyage (--apply)' : '— SIMULATION (ajoutez --apply pour appliquer)');

  let totalChanged = 0;

  // 1) Notifications (titre + message)
  // SQLite ne connaît pas les classes Unicode émojis en LIKE — on lit tout,
  // c'est peu volumineux, et le nettoyage se fait en mémoire.
  const allNotifications = await db.notification.findMany({ select: { id: true, title: true, message: true } });
  let notifChanged = 0;
  for (const n of allNotifications) {
    const t = clean(n.title);
    const m = clean(n.message);
    if (t !== null || m !== null) {
      notifChanged++;
      if (APPLY) {
        await db.notification.update({
          where: { id: n.id },
          data: { title: t ?? n.title, message: m ?? n.message },
        });
      }
    }
  }
  console.log(`  Notifications : ${notifChanged} ligne(s) ${APPLY ? 'nettoyée(s)' : 'à nettoyer'} (sur ${allNotifications.length})`);
  totalChanged += notifChanged;

  // 2) Historique du portefeuille
  const allWallet = await db.walletTransaction.findMany({ select: { id: true, description: true } });
  let walletChanged = 0;
  for (const w of allWallet) {
    const d = clean(w.description);
    if (d !== null) {
      walletChanged++;
      if (APPLY) {
        await db.walletTransaction.update({ where: { id: w.id }, data: { description: d } });
      }
    }
  }
  console.log(`  Transactions portefeuille : ${walletChanged} ligne(s) ${APPLY ? 'nettoyée(s)' : 'à nettoyer'} (sur ${allWallet.length})`);
  totalChanged += walletChanged;

  // 3) Chronologie de suivi
  const allTracking = await db.trackingEvent.findMany({ select: { id: true, message: true } });
  let trackingChanged = 0;
  for (const t of allTracking) {
    const m = clean(t.message);
    if (m !== null) {
      trackingChanged++;
      if (APPLY) {
        await db.trackingEvent.update({ where: { id: t.id }, data: { message: m } });
      }
    }
  }
  console.log(`  Événements de suivi : ${trackingChanged} ligne(s) ${APPLY ? 'nettoyée(s)' : 'à nettoyer'} (sur ${allTracking.length})`);
  totalChanged += trackingChanged;

  // 4) Chat — messages TEXTE uniquement (le JSON localisation/image est exclu)
  const allMessages = await db.message.findMany({ where: { type: 'TEXT' }, select: { id: true, content: true } });
  let msgChanged = 0;
  for (const msg of allMessages) {
    const c = clean(msg.content);
    if (c !== null) {
      msgChanged++;
      if (APPLY) {
        await db.message.update({ where: { id: msg.id }, data: { content: c } });
      }
    }
  }
  console.log(`  Messages de chat : ${msgChanged} ligne(s) ${APPLY ? 'nettoyée(s)' : 'à nettoyer'} (sur ${allMessages.length})`);
  totalChanged += msgChanged;

  console.log(
    APPLY
      ? `\n Terminé : ${totalChanged} ligne(s) modifiée(s) au total.`
      : `\n Simulation : ${totalChanged} ligne(s) seraient modifiées. Relancez avec --apply pour nettoyer.`
  );
  process.exit(0);
}

main().catch((e) => {
  console.error('Nettoyage interrompu :', e);
  process.exit(1);
});
