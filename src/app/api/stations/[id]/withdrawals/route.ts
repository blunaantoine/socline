import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { notify } from '@/lib/notify';

export const dynamic = 'force-dynamic';

// POST /api/stations/[id]/withdrawals — demande de retrait du portefeuille
// STATION (parité avec le parcours laveur).
//
// Règles appliquées côté serveur :
//   · seul le PROPRIÉTAIRE de la station peut demander un retrait ;
//   · station active uniquement ;
//   · montant dans les limites de l'opérateur Mobile Money choisi ;
//   · solde disponible SUFFISANT (earningsBalance) ;
//   · commission espèces impayée (cashDebt) → demande bloquée jusqu'à
//     régularisation (même règle que les laveurs) ;
//   · une seule demande PENDING à la fois ;
//   · le débit n'a lieu qu'à l'APPROBATION admin (processStationWithdrawal).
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
    const phoneNumber = String(body?.phoneNumber ?? '').replace(/[\s\-().]/g, '');
    const operatorId = String(body?.operatorId ?? '');

    // Seul le propriétaire de la station peut demander un retrait.
    const station = await db.station.findUnique({
      where: { id },
      select: { id: true, ownerId: true, name: true, isActive: true, earningsBalance: true, cashDebt: true },
    });
    if (!station) {
      return NextResponse.json({ success: false, error: 'Station introuvable' }, { status: 404 });
    }
    if (station.ownerId !== session.id) {
      return NextResponse.json({ success: false, error: 'Accès non autorisé' }, { status: 403 });
    }
    if (!station.isActive) {
      return NextResponse.json(
        { success: false, error: 'Votre station est désactivée — contactez SOCLINE.' },
        { status: 403 }
      );
    }

    if (!Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ success: false, error: 'Montant invalide' }, { status: 400 });
    }

    // Opérateur Mobile Money : limites et validité.
    const operator = await db.mobileMoneyOperator.findUnique({ where: { id: operatorId } });
    if (!operator || !operator.isActive) {
      return NextResponse.json({ success: false, error: 'Opérateur non disponible' }, { status: 400 });
    }
    if (amount < operator.minAmount || amount > operator.maxAmount) {
      return NextResponse.json(
        {
          success: false,
          error: `Montant hors limites : entre ${operator.minAmount.toLocaleString('fr-FR')} et ${operator.maxAmount.toLocaleString('fr-FR')} XOF.`,
        },
        { status: 400 }
      );
    }
    if (phoneNumber.length < 8) {
      return NextResponse.json(
        { success: false, error: 'Numéro Mobile Money requis (8 chiffres minimum)' },
        { status: 400 }
      );
    }

    // Solde disponible suffisant.
    if (amount > station.earningsBalance) {
      return NextResponse.json(
        {
          success: false,
          error: `Solde insuffisant : ${Math.round(station.earningsBalance).toLocaleString('fr-FR')} XOF disponibles.`,
        },
        { status: 400 }
      );
    }

    // Commission espèces impayée → retrait bloqué (parité laveur).
    if (station.cashDebt > 0) {
      return NextResponse.json(
        {
          success: false,
          error: `Commission espèces non réglée (${Math.round(station.cashDebt).toLocaleString('fr-FR')} XOF). Régularisez-la avant de retirer.`,
        },
        { status: 400 }
      );
    }

    // Une seule demande en attente à la fois.
    const pending = await db.stationWithdrawal.findFirst({
      where: { stationId: id, status: 'PENDING' },
    });
    if (pending) {
      return NextResponse.json(
        { success: false, error: 'Votre station a déjà une demande de retrait en attente' },
        { status: 400 }
      );
    }

    const withdrawal = await db.stationWithdrawal.create({
      data: {
        stationId: id,
        amount,
        fee: 0,
        phoneNumber,
        operator: operator.name,
        status: 'PENDING',
      },
    });

    // Notification des administrateurs (validation manuelle).
    try {
      const admins = await db.user.findMany({
        where: { role: 'ADMIN', isActive: true },
        select: { id: true },
      });
      await Promise.all(
        admins.map((a) =>
          notify({
            userId: a.id,
            title: 'Nouvelle demande de retrait station',
            message: `${station.name} demande un retrait de ${amount.toLocaleString('fr-FR')} XOF vers ${phoneNumber} (${operator.name}).`,
            type: 'payment',
            data: { withdrawalId: withdrawal.id, stationId: id, kind: 'station' },
          }).catch(() => undefined)
        )
      );
    } catch { /* best-effort */ }

    return NextResponse.json({
      success: true,
      message: 'Demande de retrait enregistrée — un administrateur la traitera.',
      withdrawal,
    });
  } catch (error) {
    console.error('Station withdrawal request error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors de la demande de retrait' },
      { status: 500 }
    );
  }
}
