import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';

export const dynamic = 'force-dynamic';

// GET /api/stations/[id]/wallet — portefeuille de la station partenaire.
//
// BUG-015 / espace station : chaque station possède son PROPRE portefeuille,
// distinct de celui des laveurs indépendants. Accès réservé au propriétaire
// de la station ou à un administrateur (contrôle financier de l'admin).
//
// Contenu : solde disponible (earningsBalance), gains cumulés, commission
// SOCLINE prélevée, dette d'espèces (à régulariser), historique complet du
// registre comptable (EARNING / WITHDRAWAL / DEBT_SETTLEMENT / CORRECTION)
// et demandes de retrait.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth(request);
  if (!auth.authorized || !auth.user) return auth.response!;
  const session = auth.user;

  try {
    const { id } = await params;

    const station = await db.station.findUnique({
      where: { id },
      select: { id: true, ownerId: true, name: true, isActive: true },
    });
    if (!station) {
      return NextResponse.json({ success: false, error: 'Station introuvable' }, { status: 404 });
    }
    if (session.role !== 'ADMIN' && station.ownerId !== session.id) {
      return NextResponse.json({ success: false, error: 'Accès non autorisé' }, { status: 403 });
    }

    const [full, ledger, withdrawals, pendingCount] = await Promise.all([
      db.station.findUnique({
        where: { id },
        select: {
          earningsBalance: true,
          totalEarnings: true,
          commissionTotal: true,
          cashDebt: true,
        },
      }),
      db.providerLedgerEntry.findMany({
        where: { stationId: id },
        orderBy: { createdAt: 'desc' },
        take: 60,
      }),
      db.stationWithdrawal.findMany({
        where: { stationId: id },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      db.stationWithdrawal.count({ where: { stationId: id, status: 'PENDING' } }),
    ]);

    return NextResponse.json({
      success: true,
      wallet: {
        balance: full?.earningsBalance ?? 0,
        totalEarnings: full?.totalEarnings ?? 0,
        commissionTotal: full?.commissionTotal ?? 0,
        cashDebt: full?.cashDebt ?? 0,
        pendingWithdrawals: pendingCount,
      },
      ledger,
      withdrawals,
    });
  } catch (error) {
    console.error('Station wallet error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors de la lecture du portefeuille' },
      { status: 500 }
    );
  }
}
