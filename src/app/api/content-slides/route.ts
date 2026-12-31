import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

// GET /api/content-slides?slot=… — slides PUBLIÉES d'un emplacement (actives
// et dans leur période de diffusion). Public : contenus marketing uniquement,
// jamais de données personnelles. Les statistiques passent par /event.
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const slot = searchParams.get('slot');
    if (!slot) {
      return NextResponse.json({ error: 'Slot requis' }, { status: 400 });
    }
    const now = new Date();
    const slides = await db.contentSlide.findMany({
      where: {
        slot,
        isActive: true,
        OR: [
          { startDate: null, endDate: null },
          { startDate: { lte: now }, endDate: null },
          { startDate: null, endDate: { gte: now } },
          { startDate: { lte: now }, endDate: { gte: now } },
        ],
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        slot: true,
        title: true,
        description: true,
        image: true,
        targetUrl: true,
      },
    });
    return NextResponse.json({ success: true, slides });
  } catch (error) {
    console.error('Get content slides error:', error);
    return NextResponse.json({ success: true, slides: [] });
  }
}
