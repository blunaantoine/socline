import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAdmin } from '@/lib/auth';
import { processWithdrawal, processStationWithdrawal } from '@/lib/wallet-actions';

// GET /api/admin/withdrawals - Get pending withdrawals
export async function GET(request: NextRequest) {
  // Check admin authorization
  const { authorized, response } = await requireAdmin(request);
  if (!authorized) return response;

  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status') || 'PENDING';
    const statusFilter = status === 'ALL' ? undefined : (status as 'PENDING' | 'APPROVED' | 'PROCESSING' | 'COMPLETED' | 'REJECTED');

    // BUG-015 / portefeuille station : la liste couvre les DEUX circuits —
    // laveurs indépendants (washerWithdrawal) et stations partenaires
    // (stationWithdrawal). Chaque élément porte son `kind`.
    const [washerWithdrawals, stationWithdrawals] = await Promise.all([
      db.washerWithdrawal.findMany({
        where: statusFilter ? { status: statusFilter } : {},
        orderBy: { createdAt: 'desc' },
        include: {
          washer: {
            include: {
              user: { select: { id: true, name: true, phone: true } },
            },
          },
        },
      }),
      db.stationWithdrawal.findMany({
        where: statusFilter ? { status: statusFilter } : {},
        orderBy: { createdAt: 'desc' },
        include: {
          station: {
            select: { id: true, name: true, owner: { select: { id: true, name: true, phone: true } } },
          },
        },
      }),
    ]);

    return NextResponse.json({
      success: true,
      withdrawals: [
        ...washerWithdrawals.map((w) => ({ ...w, kind: 'washer' as const })),
        ...stationWithdrawals.map((w) => ({
          ...w,
          kind: 'station' as const,
          // Même forme que les retraits laveur pour l'interface admin
          // (Affichage + traitement) — le kind distingue les circuits.
          washer: null,
          stationName: w.station?.name ?? 'Station',
          stationOwnerPhone: w.station?.owner?.phone ?? null,
        })),
      ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    });
  } catch (error) {
    console.error('Get withdrawals error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors de la récupération des retraits' },
      { status: 500 }
    );
  }
}

// PATCH /api/admin/withdrawals - Approve or reject withdrawal
// Delegates to the shared atomic processor (guarded status flip + earnings
// debit inside ONE transaction) and notifies the washer in-app, in realtime
// and by SMS.
export async function PATCH(request: NextRequest) {
  // Check admin authorization
  const { authorized, response } = await requireAdmin(request);
  if (!authorized) return response;

  try {
    const body = await request.json();
    const { withdrawalId, action, kind } = body;

    if (!withdrawalId || !action) {
      return NextResponse.json(
        { success: false, error: 'Paramètres manquants' },
        { status: 400 }
      );
    }

    if (action !== 'approve' && action !== 'reject') {
      return NextResponse.json(
        { success: false, error: 'Action invalide' },
        { status: 400 }
      );
    }

    // BUG-015 : retrait STATION → processeur dédié (registre + solde de la
    // station, jamais ceux d'un laveur indépendant).
    if (kind === 'station') {
      const result = await processStationWithdrawal(withdrawalId, action);
      if (!result.ok) {
        const status =
          result.code === 'NOT_FOUND' ? 404
          : result.code === 'ALREADY_PROCESSED' ? 409
          : result.code === 'COMMISSION_DEBT' || result.code === 'INSUFFICIENT_EARNINGS' ? 400
          : 500;
        return NextResponse.json({ success: false, error: result.error, code: result.code }, { status });
      }
      return NextResponse.json({
        success: true,
        message: action === 'approve' ? 'Retrait station approuvé et payé' : 'Retrait station rejeté',
      });
    }

    const result = await processWithdrawal(withdrawalId, action);

    if (!result.ok) {
      const status =
        result.code === 'NOT_FOUND'
          ? 404
          : result.code === 'ALREADY_PROCESSED'
            ? 400
            : 500;
      const message =
        result.code === 'NOT_FOUND'
          ? 'Retrait non trouvé'
          : result.code === 'ALREADY_PROCESSED'
            ? 'Ce retrait a déjà été traité'
            : result.error || 'Erreur lors du traitement';
      return NextResponse.json({ success: false, error: message }, { status });
    }

    return NextResponse.json({
      success: true,
      message: action === 'approve' ? 'Retrait approuvé' : 'Retrait rejeté',
    });
  } catch (error) {
    console.error('Withdrawal action error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors du traitement' },
      { status: 500 }
    );
  }
}
