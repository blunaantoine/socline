import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAdmin } from '@/lib/auth';

// GET /api/admin/stations/[id] — Fiche complète d'une station (BUG-002) :
// infos générales, responsable (+ profil laveur), TOUS les services (actifs
// et inactifs) avec leurs tarifs, laveurs rattachés, nombre de commandes.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const { id } = await params;

    const station = await db.station.findUnique({
      where: { id },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            isActive: true,
            washer: { select: { id: true, isVerified: true, isAvailable: true } },
          },
        },
        services: { orderBy: { price: 'asc' } },
        washers: {
          select: {
            id: true,
            isAvailable: true,
            isVerified: true,
            user: { select: { name: true, phone: true } },
          },
        },
        _count: { select: { orders: true, washers: true, services: true } },
      },
    });

    if (!station) {
      return NextResponse.json(
        { success: false, error: 'Station introuvable' },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, station });
  } catch (error) {
    console.error('Get admin station detail error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors du chargement de la station' },
      { status: 500 }
    );
  }
}

// PATCH /api/admin/stations/[id] — Modification par l'administration (BUG-002) :
// infos générales (nom, description, adresse, contact, coordonnées, images),
// activation, et rattachement du compte responsable (ownerId).
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const { id } = await params;
    const body = await request.json();
    const {
      name, description, address, phone, email,
      latitude, longitude, images, isActive, ownerId,
    } = body;

    const existing = await db.station.findUnique({ where: { id }, select: { id: true } });
    if (!existing) {
      return NextResponse.json(
        { success: false, error: 'Station introuvable' },
        { status: 404 }
      );
    }

    const updateData: any = {};
    if (name !== undefined && String(name).trim()) updateData.name = String(name).trim();
    if (description !== undefined) updateData.description = description || null;
    if (address !== undefined && String(address).trim()) updateData.address = String(address).trim();
    if (phone !== undefined) updateData.phone = phone || null;
    if (email !== undefined) updateData.email = email || null;
    if (latitude !== undefined) updateData.latitude = latitude === null ? null : parseFloat(latitude);
    if (longitude !== undefined) updateData.longitude = longitude === null ? null : parseFloat(longitude);
    if (images !== undefined) updateData.images = images;
    if (isActive !== undefined) updateData.isActive = Boolean(isActive);

    // Rattachement / changement de responsable.
    if (ownerId !== undefined) {
      if (!ownerId) {
        updateData.ownerId = null;
      } else {
        const owner = await db.user.findUnique({
          where: { id: ownerId },
          include: { washer: true },
        });
        if (!owner) {
          return NextResponse.json(
            { success: false, error: 'Utilisateur responsable introuvable' },
            { status: 400 }
          );
        }
        updateData.ownerId = owner.id;
        // Si le nouveau responsable a un profil STATION_OWNER, on le lie à la station.
        if (owner.washer?.washerType === 'STATION_OWNER') {
          await db.washer.update({
            where: { id: owner.washer.id },
            data: { stationId: id },
          });
        }
      }
    }

    const station = await db.station.update({
      where: { id },
      data: updateData,
      include: {
        owner: { select: { id: true, name: true, phone: true } },
        services: { orderBy: { price: 'asc' } },
      },
    });

    return NextResponse.json({ success: true, station });
  } catch (error) {
    console.error('Update admin station error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors de la mise à jour de la station' },
      { status: 500 }
    );
  }
}
