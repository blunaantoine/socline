import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { hashPin, requireAdmin } from '@/lib/auth';
import { notify } from '@/lib/notify';
import { settleCashDebt } from '@/lib/provider-ledger';

// POST /api/admin/washers - Create a new washer
export async function POST(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) {
    return auth.response!;
  }
  try {
    const body = await request.json();
    const { name, phone, email, pin, isVerified, userId } = body;

    if (!phone) {
      return NextResponse.json({ error: 'Le téléphone est requis' }, { status: 400 });
    }

    // Validate optional PIN format (4 digits) if provided
    if (pin && !/^\d{4}$/.test(pin)) {
      return NextResponse.json({ error: 'Le PIN doit contenir exactement 4 chiffres' }, { status: 400 });
    }

    // Check if user already exists
    let user = await db.user.findUnique({
      where: { phone },
    });

    if (user) {
      // User exists, check if already a washer
      const existingWasher = await db.washer.findUnique({
        where: { userId: user.id },
      });

      if (existingWasher) {
        return NextResponse.json({ error: 'Cet utilisateur est déjà un laveur' }, { status: 400 });
      }

      // Update user role to WASHER
      user = await db.user.update({
        where: { id: user.id },
        data: {
          role: 'WASHER',
          name: name || user.name,
        },
      });
    } else {
      // Create new user with WASHER role
      // SECURITY: the PIN must always be stored hashed (bcrypt), never in
      // plaintext — a plaintext default ('1234') would be readable by anyone
      // with database access.
      user = await db.user.create({
        data: {
          phone,
          name: name || null,
          email: email || null,
          pin: await hashPin(pin || '1234'),
          role: 'WASHER',
          isActive: true,
        },
      });
    }

    // Create washer profile
    const washer = await db.washer.create({
      data: {
        userId: user.id,
        isAvailable: true,
        isVerified: isVerified !== undefined ? isVerified : true, // Auto-verify by default
        rating: 0,
        totalRatings: 0,
        totalEarnings: 0,
        completedJobs: 0,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
          },
        },
      },
    });

    return NextResponse.json({
      success: true,
      washer: {
        id: washer.id,
        name: washer.user.name,
        phone: washer.user.phone,
        email: washer.user.email,
        isVerified: washer.isVerified,
        isAvailable: washer.isAvailable,
      },
    });
  } catch (error) {
    console.error('Create washer error:', error);
    return NextResponse.json({ error: 'Erreur lors de la création' }, { status: 500 });
  }
}

// GET /api/admin/washers - Get all washers
export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) {
    return auth.response!;
  }
  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const status = searchParams.get('status'); // 'pending', 'verified', 'all'

    const where = {
      // Comptes supprimés (anonymisés) masqués de la liste.
      user: {
        deletedAt: null,
        ...(search && {
          OR: [
            { name: { contains: search } },
            { phone: { contains: search } },
          ],
        }),
      },
      ...(status === 'pending' && { isVerified: false }),
      ...(status === 'verified' && { isVerified: true }),
    };

    const washers = await db.washer.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Get order counts for each washer
    const washersWithOrders = await Promise.all(
      washers.map(async (washer) => {
        const completedOrders = await db.order.count({
          where: { washerId: washer.id, status: 'COMPLETED' },
        });

        // BUG-007 : « earnings » = le SOLDE disponible du laveur
        // (Washer.totalEarnings — même source que son portefeuille) et non
        // plus un agrégat recalculé divergent (l'ancienne formule comptait
        // les prestations espèces jamais créditées : deux « gains »
        // différents pour le même laveur selon l'écran).
        // Chiffres additionnels lisibles depuis le REGISTRE comptable :
        // revenu brut cumulé + commissions SOCLINE (vérifiables).
        const [ledgerEarning, ledgerCommission] = await Promise.all([
          db.providerLedgerEntry.aggregate({
            where: { washerId: washer.id, type: 'EARNING' },
            _sum: { amount: true },
          }),
          db.providerLedgerEntry.aggregate({
            where: { washerId: washer.id, OR: [{ type: 'COMMISSION' }, { type: 'CASH_COMMISSION_DEBT' }] },
            _sum: { amount: true },
            _count: true,
          }),
        ]);
        const commissionsBooked = await db.order.aggregate({
          where: { washerId: washer.id, status: 'COMPLETED' },
          _sum: { commission: true },
        });

        return {
          id: washer.id,
          userId: washer.userId,
          name: washer.user.name || 'N/A',
          phone: washer.user.phone,
          email: washer.user.email || '',
          rating: washer.rating,
          totalRatings: washer.totalRatings,
          completedJobs: completedOrders,
          // Solde disponible — LA même valeur que celle du portefeuille du
          // laveur (cohérence admin ↔ laveur, exigée par l'audit BUG-007).
          earnings: washer.totalEarnings,
          // Chiffres du registre (audit) : revenus cumulés entrés au solde,
          // commissions inscrites et nombre d'écritures.
          ledgerEarningsCredited: ledgerEarning._sum.amount || 0,
          commissionsTotal: commissionsBooked._sum.commission || 0,
          ledgerCommissionEntries: ledgerCommission._count,
          // Commission espèces à recouvrer (encaissements CASH non soldés)
          cashDebt: washer.cashDebt,
          isAvailable: washer.isAvailable,
          isVerified: washer.isVerified,
          createdAt: washer.user.createdAt,
        };
      })
    );

    return NextResponse.json({
      success: true,
      washers: washersWithOrders,
    });
  } catch (error) {
    console.error('Get washers error:', error);
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 });
  }
}

// PATCH /api/admin/washers - Update washer (verify, etc.)
export async function PATCH(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) {
    return auth.response!;
  }
  try {
    const body = await request.json();
    const { washerId, action } = body; // action: 'verify', 'reject', 'suspend', 'recover-commission'

    if (!washerId || !action) {
      return NextResponse.json({ error: 'Paramètres manquants' }, { status: 400 });
    }

    // ---------------------------------------------------------------
    // RECOUVREMENT DE LA COMMISSION ESPÈCES — déduit la dette (cashDebt)
    // du solde du PORTEFEUILLE du laveur (ex: après un rechargement).
    // Réglages partiels supportés : on recouvre min(cashDebt, balance).
    // ---------------------------------------------------------------
    if (action === 'recover-commission') {
      const washer = await db.washer.findUnique({
        where: { id: washerId },
        include: { user: { select: { name: true, phone: true } } },
      });

      if (!washer) {
        return NextResponse.json({ error: 'Laveur non trouvé' }, { status: 404 });
      }

      if (washer.cashDebt <= 0) {
        return NextResponse.json(
          { error: 'Ce laveur n\'a aucune commission espèces à recouvrer' },
          { status: 400 }
        );
      }

      // BUG-007 : le recouvrement admin utilise le MÊME moteur que le
      // règlement laveur (settleCashDebt) : portefeuille de recharge d'abord,
      // sinon prélèvement sur les gains disponibles (netting). Chaque
      // recouvrement écrit son entrée DEBT_SETTLEMENT dans le registre —
      // plus jamais de décompte silencieux.
      const wallet = await db.wallet.findUnique({
        where: { userId: washer.userId },
      });
      const source: 'WALLET' | 'EARNINGS' =
        wallet && wallet.balance > 0 ? 'WALLET' : 'EARNINGS';

      const result = await db.$transaction(async (tx) =>
        settleCashDebt(tx, {
          washerId: washer.id,
          source,
          userId: washer.userId,
        })
      );

      const remaining = result.remainingDebt;
      const fmt = (n: number) => n.toLocaleString('fr-FR');

      // Trace: notify the washer — best-effort.
      try {
        await notify({
          userId: washer.userId,
          type: 'payment',
          title: 'Commission recouvrée 💰',
          message: remaining > 0
            ? `${fmt(result.settled)} XOF de commission ont été prélevés par l'administration (${result.fromWallet > 0 ? 'portefeuille' : 'gains'}). Reste dû : ${fmt(remaining)} XOF.`
            : `${fmt(result.settled)} XOF de commission ont été prélevés par l'administration (${result.fromWallet > 0 ? 'portefeuille' : 'gains'}). Votre dette est soldée ✅`,
          data: { recovered: result.settled, remaining },
        });
      } catch (error) {
        console.warn('[AdminRecoverCommission] notification failed:', error);
      }

      return NextResponse.json({
        success: true,
        recovered: result.settled,
        remainingDebt: remaining,
        message:
          remaining > 0
            ? `${fmt(result.settled)} XOF recouvrés. Reste dû : ${fmt(remaining)} XOF.`
            : `Commission entièrement recouvrée (${fmt(result.settled)} XOF) ✅`,
      });
    }

    let updateData: any = {};

    switch (action) {
      case 'verify':
        updateData.isVerified = true;
        break;
      case 'reject':
      case 'suspend':
        // For reject/suspend, we would need to delete or deactivate
        // For now, just mark as not verified
        updateData.isVerified = false;
        break;
      default:
        return NextResponse.json({ error: 'Action invalide' }, { status: 400 });
    }

    const washer = await db.washer.update({
      where: { id: washerId },
      data: updateData,
      include: {
        user: { select: { name: true, phone: true } },
      },
    });

    // BUG-001 : le candidat est informé de la décision (validation ou rejet).
    // Best-effort — n'empêche jamais la mise à jour de réussir.
    try {
      if (action === 'verify') {
        await notify({
          userId: washer.userId,
          type: 'system',
          title: 'Compte laveur validé ✅',
          message: 'Félicitations ! Votre compte partenaire SOCLINE est validé. Vous avez désormais accès à votre espace laveur : passez « En ligne » pour recevoir des prestations.',
          data: { kind: 'WASHER_APPROVED', washerId: washer.id },
        });
      } else {
        await notify({
          userId: washer.userId,
          type: 'system',
          title: action === 'suspend' ? 'Compte laveur suspendu ⛔' : 'Candidature non validée ❌',
          message: action === 'suspend'
            ? 'Votre compte laveur a été suspendu par l\'administration. Contactez le support SOCLINE pour plus d\'informations.'
            : 'Votre candidature partenaire n\'a pas été validée par l\'administration. Contactez le support SOCLINE pour plus d\'informations.',
          data: { kind: 'WASHER_REJECTED', washerId: washer.id },
        });
      }
    } catch (error) {
      console.warn('[AdminWashers] notification failed:', error);
    }

    return NextResponse.json({ success: true, washer });
  } catch (error) {
    console.error('Update washer error:', error);
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 });
  }
}
