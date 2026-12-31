import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

// POST /api/content-slides/[id]/event — comptabilise une impression ou un clic
// (statistiques publicitaires consultables par l'admin). Best-effort : la
// slide peut avoir été supprimée entre-temps, on n'échoue jamais côté client.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => null);
    const type = body?.type === 'click' ? 'click' : body?.type === 'impression' ? 'impression' : null;
    if (!type) {
      return NextResponse.json({ error: 'Type invalide' }, { status: 400 });
    }
    await db.contentSlide.update({
      where: { id },
      data: type === 'click' ? { clicks: { increment: 1 } } : { impressions: { increment: 1 } },
    });
    return NextResponse.json({ success: true });
  } catch {
    // Statistique best-effort — jamais d'erreur visible côté client.
    return NextResponse.json({ success: true });
  }
}
