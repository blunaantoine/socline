// ---------------------------------------------------------------------------
// Politique de commission espèces (BUG-007) — délai de régularisation.
//
// Quand un laveur encaisse un paiement EN ESPÈCES, la commission SOCLINE
// devient une dette (Washer.cashDebt). Tant qu'elle n'est pas réglée :
//   - ses retraits sont bloqués (garde existant) ;
//   - ses NOUVELLES acceptations sont bloquées (ajout BUG-007) ;
//   - un délai de régularisation de 1 à 3 h maximum court (commissionDueAt).
// À l'expiration, ses prestations déjà attribuées sont remises dans le circuit
// de recherche (scheduler commission-deadline-scheduler).
//
// Le délai est LISIBLE dans la table settings (clé commission_deadline_hours)
// pour rester ajustable par SOCLINE, sans redéploiement. Défaut : 3 h (borne
// haute de la fourchette demandée). Les critères différenciés par laveur
// (régularité, historique de règlement) restent à définir par SOCLINE —
// point de politique métier signalé dans le rapport.
// ---------------------------------------------------------------------------
import { db } from '@/lib/db';

export const COMMISSION_DEADLINE_SETTING_KEY = 'commission_deadline_hours';
export const DEFAULT_COMMISSION_DEADLINE_HOURS = 3;
export const MIN_COMMISSION_DEADLINE_HOURS = 1;
export const MAX_COMMISSION_DEADLINE_HOURS = 3;

/** Délai de régularisation en heures (configuré, borné 1-3, défaut 3). */
export async function getCommissionDeadlineHours(): Promise<number> {
  try {
    const row = await db.setting.findUnique({
      where: { key: COMMISSION_DEADLINE_SETTING_KEY },
    });
    const parsed = Number(row?.value);
    if (!Number.isFinite(parsed)) return DEFAULT_COMMISSION_DEADLINE_HOURS;
    return Math.min(
      MAX_COMMISSION_DEADLINE_HOURS,
      Math.max(MIN_COMMISSION_DEADLINE_HOURS, Math.round(parsed))
    );
  } catch {
    return DEFAULT_COMMISSION_DEADLINE_HOURS;
  }
}

/** Libellé du temps restant avant une échéance ISO (« 2 h 05 », « 12 min »…). */
export function formatRemainingTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return null;
  if (ms <= 0) return 'délai expiré';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`;
}
