import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAdmin } from '@/lib/auth';

export const dynamic = 'force-dynamic';

// ---------------------------------------------------------------------------
// ÉVOLUTIONS 003 / 004 / 005 — gestion administrative des contenus
// (carrousels de l'accueil et du paiement, espaces publicitaires du suivi).
// L'admin crée / modifie / supprime / active / réordonne des slides par
// EMPLACEMENT (slot) et consulte les statistiques d'impressions et de clics.
// ---------------------------------------------------------------------------
const VALID_SLOTS = [
  'HOMEPAGE_CAROUSEL_2',
  'PAYMENT_STEP',
  'TRACKING_ACCEPTED',
  'TRACKING_EN_ROUTE',
  'TRACKING_WASHING',
  'TRACKING_DONE',
  'ORDER_HISTORY',
];

export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) return auth.response!;
  try {
    const slides = await db.contentSlide.findMany({
      orderBy: [{ slot: 'asc' }, { sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
    return NextResponse.json({ success: true, slides, slots: VALID_SLOTS });
  } catch (error) {
    console.error('Get content slides (admin) error:', error);
    return NextResponse.json({ error: 'Erreur serveur' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) return auth.response!;
  try {
    const body = await request.json();
    const { slot, title, description, image, targetUrl, isActive, sortOrder, startDate, endDate } = body || {};
    if (!slot || !VALID_SLOTS.includes(slot)) {
      return NextResponse.json({ error: 'Emplacement invalide' }, { status: 400 });
    }
    if (!image && !title) {
      return NextResponse.json({ error: 'Une image ou un titre est requis' }, { status: 400 });
    }
    const slide = await db.contentSlide.create({
      data: {
        slot,
        title: typeof title === 'string' ? title : null,
        description: typeof description === 'string' ? description : null,
        image: typeof image === 'string' && image ? image : null,
        targetUrl: typeof targetUrl === 'string' && targetUrl ? targetUrl : null,
        isActive: isActive !== false,
        sortOrder: Number.isFinite(Number(sortOrder)) ? Math.round(Number(sortOrder)) : 0,
        startDate: startDate ? new Date(startDate) : null,
        endDate: endDate ? new Date(endDate) : null,
      },
    });
    return NextResponse.json({ success: true, slide });
  } catch (error) {
    console.error('Create content slide error:', error);
    return NextResponse.json({ error: 'Erreur lors de la création' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) return auth.response!;
  try {
    const body = await request.json();
    const { id, ...changes } = body || {};
    if (!id) {
      return NextResponse.json({ error: 'ID requis' }, { status: 400 });
    }
    const data: Record<string, unknown> = {};
    if (typeof changes.title === 'string') data.title = changes.title;
    if (typeof changes.description === 'string') data.description = changes.description;
    if (typeof changes.image === 'string') data.image = changes.image || null;
    if (typeof changes.targetUrl === 'string') data.targetUrl = changes.targetUrl || null;
    if (typeof changes.isActive === 'boolean') data.isActive = changes.isActive;
    if (Number.isFinite(Number(changes.sortOrder))) data.sortOrder = Math.round(Number(changes.sortOrder));
    if (changes.startDate) data.startDate = new Date(changes.startDate);
    if (changes.endDate) data.endDate = new Date(changes.endDate);
    const slide = await db.contentSlide.update({ where: { id }, data });
    return NextResponse.json({ success: true, slide });
  } catch (error) {
    console.error('Update content slide error:', error);
    return NextResponse.json({ error: 'Erreur lors de la modification' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) return auth.response!;
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    if (!id) {
      return NextResponse.json({ error: 'ID requis' }, { status: 400 });
    }
    await db.contentSlide.delete({ where: { id } });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Delete content slide error:', error);
    return NextResponse.json({ error: 'Erreur lors de la suppression' }, { status: 500 });
  }
}
