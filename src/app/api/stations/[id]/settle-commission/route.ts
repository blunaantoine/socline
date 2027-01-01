import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { notify } from '@/lib/notify';
import { settleStationCashDebt } from '@/lib/provider-ledger';

export const dynamic = 'force-dynamic';

// POST /api/stations/[id]/settle-commission — la station règle elle-même sa
// commission espèces due (cashDebt) depuis son solde disponible. Parité avec
// le parcours laveur (BUG-007) : une dette non réglée bloque les retraits ET
// les nouvelles acceptations ; ce bout de boucle évite l'impasse.
//
// Règles :
//   · seul le PROPRIÉTAIRE de la station (ou un admin) peut déclencher ;
//   · montant optionnel — défaut : TOUTE la dette ;
//   · le solde disponible (earningsBalance) doit couvrir le montant ;
//   · écriture DEBT_SETTLEMENT dans le registre de la station (audit) ;
//   · les administrateurs sont notifiés (traçabilité du règlement).
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth(request);
  if (!auth.authorized || !auth.user) return auth.response!;
  const session = auth.user;

  try {
    const { id } = await params;
    const body = await request.json().catch(() => null);
    const amount = Math.round(Number(body?.amount));

    const station = await db.station.findUnique({
      where: { id },
      select: { id: true, ownerId: true, name: true, cashDebt: true, earningsBalance: true },
    });
    if (!station) {
      return NextResponse.json({ success: false, error: 'Station introuvable' }, { status: 404 });
    }
    if (session.role !== 'ADMIN' && station.ownerId !== session.id) {
      return NextResponse.json({ success: false, error: 'Accès non autorisé' }, { status: 403 });
    }

    if (station.cashDebt <= 0) {
      return NextResponse.json(
        { success: false, error: 'Aucune commission espèces à régler.' },
        { status: 400 }
      );
    }

    const result = await db.$transaction(async (tx) =>
      settleStationCashDebt(tx, { stationId: id, amount: Number.isFinite(amount) && amount > 0 ? amount : undefined })
    );

    // Traçabilité côté administration (audit financier).
    try {
      const admins = await db.user.findMany({
        where: { role: 'ADMIN', isActive: true },
        select: { id: true },
      });
      await Promise.all(
        admins.map((a) =>
          notify({
            userId: a.id,
            title: 'Commission espèces réglée par une station',
            message: `${station.name} a réglé ${result.settled.toLocaleString('fr-FR')} XOF de commission espèces depuis son solde. Dette restante : ${result.remainingDebt.toLocaleString('fr-FR')} XOF.`,
            type: 'payment',
            data: { stationId: id, settled: result.settled, remainingDebt: result.remainingDebt },
          }).catch(() => undefined)
        )
      );
    } catch { /* best-effort */ }

    return NextResponse.json({
      success: true,
      message:
        result.remainingDebt > 0
          ? `Acompte de ${result.settled.toLocaleString('fr-FR')} XOF enregistré — il reste ${result.remainingDebt.toLocaleString('fr-FR')} XOF à régler.`
          : 'Commission espèces entièrement réglée.',
      ...result,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Erreur lors du règlement';
    console.error('Station settle-commission error:', error);
    return NextResponse.json({ success: false, error: message }, { status: 400 });
  }
}
