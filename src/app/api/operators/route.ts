import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAdmin } from '@/lib/auth';

// GET - Récupérer tous les opérateurs (public: uniquement actifs, admin: tous)
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const activeOnly = searchParams.get('activeOnly') === 'true';

    const operators = await db.mobileMoneyOperator.findMany({
      where: activeOnly ? { isActive: true } : undefined,
      orderBy: { name: 'asc' }
    });

    return NextResponse.json({
      success: true,
      operators
    });
  } catch (error) {
    console.error('Error fetching operators:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors de la récupération des opérateurs' },
      { status: 500 }
    );
  }
}

// POST - Créer ou mettre à jour un opérateur (admin seulement)
export async function POST(request: NextRequest) {
  // Sécurité : les mutations ne sont accessibles qu'à un ADMIN connecté
  // (le commentaire le prétendait mais requireAdmin n'était jamais appelé).
  const auth = await requireAdmin(request);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const data = await request.json();
    const { id, name, displayName, ussdPattern, recipientNumber, color, minAmount, maxAmount, isActive, logo } = data;

    if (!name || !displayName || !ussdPattern || !recipientNumber || !color) {
      return NextResponse.json(
        { success: false, error: 'Tous les champs sont requis' },
        { status: 400 }
      );
    }

    // Valider le pattern USSD — deux formats acceptés :
    //  - transfert vers un numéro : *145*1*{montant}*{numero}*2#
    //  - paiement marchand : *145*5*{montant}*1416831# (pas de {numero}, le
    //    code marchand de la plateforme est écrit en dur dans le pattern)
    if (!ussdPattern.includes('{montant}') || !ussdPattern.trim().endsWith('#')) {
      return NextResponse.json(
        { success: false, error: 'Le pattern USSD doit contenir {montant} et se terminer par #' },
        { status: 400 }
      );
    }

    // Logo de l'opérateur (gestion admin) :
    //   · undefined → champ non fourni : on ne touche PAS au logo existant
    //     (compatibilité avec les appels qui ne gèrent pas les logos) ;
    //   · null / ''  → SUPPRESSION du logo ;
    //   · data:image/… → logo importé par l'admin (compressé côté client,
    //     garde-fou 400 000 caractères ≈ 300 Ko) ;
    //   · https://…   → URL externe acceptée (2048 caractères max).
    let logoValue: string | null | undefined;
    if (logo !== undefined) {
      if (logo === null || logo === '') {
        logoValue = null;
      } else if (typeof logo === 'string' && logo.startsWith('data:image/') && logo.length <= 400_000) {
        logoValue = logo;
      } else if (typeof logo === 'string' && /^https?:\/\//.test(logo) && logo.length <= 2048) {
        logoValue = logo;
      } else {
        return NextResponse.json(
          { success: false, error: 'Logo invalide — importez une image ou collez une URL sécurisée.' },
          { status: 400 }
        );
      }
    }

    // Montants : le formulaire admin envoie des CHAÎNES ('100') — Prisma
    // attend un Float. Coercition systématique avec garde-fou (valeurs par
    // défaut si invalide). Corrige l'erreur 500 « Invalid value provided »
    // sur toute sauvegarde d'opérateur depuis l'interface admin.
    const minAmountNum = Number(minAmount);
    const maxAmountNum = Number(maxAmount);

    // Champs communs (le logo n'y figure QUE s'il est fourni).
    const commonFields = {
      name,
      displayName,
      ussdPattern,
      recipientNumber,
      color,
      minAmount: Number.isFinite(minAmountNum) && minAmountNum > 0 ? minAmountNum : 100,
      maxAmount: Number.isFinite(maxAmountNum) && maxAmountNum > 0 ? maxAmountNum : 500000,
      isActive: isActive ?? true,
      ...(logoValue !== undefined ? { logo: logoValue } : {}),
    };

    let operator;

    if (id) {
      // Mise à jour
      operator = await db.mobileMoneyOperator.update({
        where: { id },
        data: commonFields
      });
    } else {
      // Création
      operator = await db.mobileMoneyOperator.create({
        data: commonFields
      });
    }

    return NextResponse.json({
      success: true,
      operator
    });
  } catch (error: any) {
    console.error('Error saving operator:', error);
    if (error.code === 'P2002') {
      return NextResponse.json(
        { success: false, error: 'Un opérateur avec ce nom existe déjà' },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { success: false, error: 'Erreur lors de la sauvegarde de l\'opérateur' },
      { status: 500 }
    );
  }
}

// DELETE - Supprimer un opérateur (admin seulement)
export async function DELETE(request: NextRequest) {
  const auth = await requireAdmin(request);
  if (!auth.authorized) {
    return auth.response!;
  }

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json(
        { success: false, error: 'ID requis' },
        { status: 400 }
      );
    }

    await db.mobileMoneyOperator.delete({
      where: { id }
    });

    return NextResponse.json({
      success: true,
      message: 'Opérateur supprimé'
    });
  } catch (error) {
    console.error('Error deleting operator:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors de la suppression de l\'opérateur' },
      { status: 500 }
    );
  }
}
