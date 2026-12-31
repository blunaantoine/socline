import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

// GET /api/config/pickup-fee — montant des frais de récupération/convoyage
// (ÉVOLUTION-002), fixé par SOCLINE dans les settings (`pickup_fee`, défaut 0
// = offert). Public non sensible : le client doit connaître le montant AVANT
// de valider sa commande (exigence du rapport).
export async function GET() {
  try {
    const row = await db.setting.findUnique({ where: { key: 'pickup_fee' } });
    const parsed = Number(row?.value);
    const pickupFee = Number.isFinite(parsed) && parsed > 0 ? Math.min(50000, Math.round(parsed)) : 0;
    return NextResponse.json({ success: true, pickupFee });
  } catch {
    return NextResponse.json({ success: true, pickupFee: 0 });
  }
}
