/**
 * instrumentation Next.js — exécuté une fois au démarrage du serveur.
 * Démarre le scheduler des rappels de rendez-vous planifiés (option C).
 * Runtime node uniquement (Prisma + socket ne vivent pas sur Edge).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startReminderScheduler } = await import('@/lib/reminder-scheduler');
    startReminderScheduler();
    // BUG-007 : expiration des délais de régularisation des commissions
    // espèces → réattribution automatique des prestations concernées.
    const { startCommissionDeadlineScheduler } = await import('@/lib/commission-deadline-scheduler');
    startCommissionDeadlineScheduler();
  }
}
