import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';

// Sécurité (BUG-002) : la modification/suppression d'un service était
// accessibles SANS AUCUNE authentification. Désormais réservé à :
//   - un ADMIN connecté, ou
//   - le propriétaire (STATION_OWNER) de la station du service.
async function guardServiceManagement(
  request: NextRequest,
  serviceId: string
): Promise<NextResponse | null> {
  const auth = await requireAuth(request);
  if (!auth.authorized) return auth.response!;
  if (auth.user!.role === 'ADMIN') return null;
  const washer = await db.washer.findUnique({ where: { userId: auth.user!.id } });
  const svc = await db.service.findUnique({ where: { id: serviceId }, select: { stationId: true } });
  if (!washer || washer.washerType !== 'STATION_OWNER' || !svc || svc.stationId !== washer.stationId) {
    return NextResponse.json({ success: false, error: 'Non autorisé' }, { status: 403 });
  }
  return null;
}

// Valid coverage values — EXTERIOR = outside only, FULL = exterior + interior
const VALID_COVERAGES = ['EXTERIOR', 'FULL'];

// GET /api/services/[id] - Get a single service
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    
    const service = await db.service.findUnique({
      where: { id },
    });

    if (!service) {
      return NextResponse.json({ error: 'Service non trouvé' }, { status: 404 });
    }

    return NextResponse.json({ success: true, service });
  } catch (error) {
    console.error('Get service error:', error);
    return NextResponse.json({ error: 'Erreur lors du chargement du service' }, { status: 500 });
  }
}

// PATCH /api/services/[id] - Update a service (admin ou propriétaire de station)
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const guard = await guardServiceManagement(request, id);
    if (guard) return guard;

    const body = await request.json();

    const { name, description, price, duration, category, isActive, coverage } = body;

    const updateData: any = {};
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (price !== undefined) updateData.price = parseInt(price);
    if (duration !== undefined) updateData.duration = parseInt(duration);
    if (category !== undefined) updateData.category = category;
    if (isActive !== undefined) updateData.isActive = isActive;
    if (coverage !== undefined) {
      if (!VALID_COVERAGES.includes(coverage)) {
        return NextResponse.json(
          { success: false, error: 'Prestation invalide (EXTERIOR ou FULL)' },
          { status: 400 }
        );
      }
      updateData.coverage = coverage;
    }

    const service = await db.service.update({
      where: { id },
      data: updateData,
    });

    return NextResponse.json({ success: true, service });
  } catch (error) {
    console.error('Update service error:', error);
    return NextResponse.json({ error: 'Erreur lors de la mise à jour du service' }, { status: 500 });
  }
}

// DELETE /api/services/[id] - Delete a service (admin ou propriétaire de station)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const guard = await guardServiceManagement(request, id);
    if (guard) return guard;

    await db.service.delete({
      where: { id },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Delete service error:', error);
    return NextResponse.json({ error: 'Erreur lors de la suppression du service' }, { status: 500 });
  }
}
