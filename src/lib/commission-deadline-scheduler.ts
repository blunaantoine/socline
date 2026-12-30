/**
 * Expiration du délai de régularisation de la commission espèces (BUG-007.2).
 *
 * Toutes les 60 s : les laveurs dont la dette de commission (cashDebt) n'est
 * pas réglée après l'échéance (commissionDueAt) voient leurs prestations
 * déjà attribuées (ACCEPTED / EN_ROUTE / ARRIVED) REMISES dans le circuit de
 * recherche d'un autre laveur disponible (retour au pool PENDING partagé).
 * Le client est informé de la réattribution, le laveur et les administrateurs aussi.
 *
 * Les prestations IN_PROGRESS ne sont JAMAIS retirées (travail commencé).
 * Le blocage des nouvelles acceptations (cashDebt > 0 → 403 dans les routes
 * PATCH /api/orders) empêche le même laveur de reprendre la prestation
 * relâchée avant d'avoir régularisé.
 *
 * Même architecture que reminder-scheduler.ts : timer unique par process
 * (garde globale anti-HMR), tick non bloquant, démarrage via
 * instrumentation.ts.
 */
import { db } from '@/lib/db';
import { notify } from '@/lib/notify';

const CHECK_INTERVAL_MS = 60_000;

let started = false;

export function startCommissionDeadlineScheduler(): void {
  if (started) return;
  started = true;

  const g = globalThis as unknown as { __soclineCommissionTimer?: ReturnType<typeof setInterval> };
  if (g.__soclineCommissionTimer) return;

  g.__soclineCommissionTimer = setInterval(() => {
    void enforceCommissionDeadlines();
  }, CHECK_INTERVAL_MS);

  if (typeof g.__soclineCommissionTimer.unref === 'function') {
    g.__soclineCommissionTimer.unref();
  }

  console.log('[CommissionDeadline] Scheduler de régularisation démarré (tick 60 s)');
}

/** Un tick — exporté pour les tests. Ne lève jamais. */
export async function enforceCommissionDeadlines(): Promise<void> {
  try {
    const now = new Date();
    const expiredWashers = await db.washer.findMany({
      where: { cashDebt: { gt: 0 }, commissionDueAt: { lt: now } },
      select: { id: true, userId: true, user: { select: { name: true } } },
    });
    if (expiredWashers.length === 0) return;

    for (const washer of expiredWashers) {
      const affected = await db.order.findMany({
        where: { washerId: washer.id, status: { in: ['ACCEPTED', 'EN_ROUTE', 'ARRIVED'] } },
        select: { id: true, orderNumber: true, clientId: true },
      });
      if (affected.length === 0) continue;

      // Réattribution : remise dans le pool partagé (pattern account-deletion).
      await db.order.updateMany({
        where: { washerId: washer.id, status: { in: ['ACCEPTED', 'EN_ROUTE', 'ARRIVED'] } },
        data: {
          status: 'PENDING',
          washerId: null,
          acceptedAt: null,
          startedAt: null,
          arrivedAt: null,
        },
      });

      for (const order of affected) {
        await notify({
          userId: order.clientId,
          type: 'order',
          title: 'Recherche d\u2019un nouveau laveur 🔍',
          message: `Le délai de votre laveur a expiré : la prestation ${order.orderNumber} a été remise en recherche. Un nouveau laveur vous sera attribué dans les meilleurs délais.`,
          data: { orderId: order.id, kind: 'REASSIGNMENT' },
        });
      }

      await notify({
        userId: washer.userId,
        type: 'payment',
        title: 'Délai de régularisation expiré ⛔',
        message: `Le délai pour régler votre commission espèces est expiré : ${affected.length} prestation(s) vous ont été retirées et remises en recherche. Régularisez depuis votre portefeuille pour pouvoir reprendre des prestations.`,
        data: { kind: 'COMMISSION_DEADLINE_EXPIRED', releasedOrders: affected.length },
      });

      const admins = await db.user.findMany({
        where: { role: 'ADMIN', isActive: true },
        select: { id: true },
      });
      for (const admin of admins) {
        await notify({
          userId: admin.id,
          type: 'payment',
          title: 'Prestations réattribuées (commission impayée) ⚠️',
          message: `${washer.user?.name ?? 'Un laveur'} n\u2019a pas réglé sa commission espèces dans le délai : ${affected.length} prestation(s) remise(s) en recherche.`,
          data: { kind: 'COMMISSION_DEADLINE_EXPIRED', washerId: washer.id },
        });
      }

      console.log(
        `[CommissionDeadline] ${affected.length} prestation(s) réattribuée(s) pour ${washer.user?.name ?? washer.id}`
      );
    }
  } catch (error) {
    // Jamais bloquant : le tick suivant réessaiera.
    console.error('[CommissionDeadline] Erreur du tick :', error);
  }
}
