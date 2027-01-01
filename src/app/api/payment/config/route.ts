// GET /api/payment/config
// Configuration de paiement PUBLIQUE (consommée par l'écran Portefeuille).
// Ne renvoie JAMAIS de clé — uniquement les moyens de paiement ACTIVÉS par
// l'admin et entièrement configurés, pour que le client choisisse librement.
//
// BUG-014 : la liste est DYNAMIQUE (aucun fournisseur codé en dur) — tout
// moyen activé par l'administrateur apparaît automatiquement ici ; un moyen
// activé mais non configuré (ou momentanément en erreur) est MASQUÉ jusqu'à
// sa configuration, sans bloquer les autres.
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { getPaymentConfig, type PaymentProvider } from '@/lib/payment-settings';

// Descriptions d'affichage côté client (une par moyen de paiement).
const PROVIDER_DESCRIPTIONS: Record<PaymentProvider, string> = {
  MIXX_USSD: 'Payez par code USSD (Mixx by Yas, Flooz) — le code est composé automatiquement, un administrateur valide le dépôt.',
  PAYDUNYA: 'Paiement en ligne sécurisé (T-Money, Moov Money, Wave…) — le solde est crédité automatiquement après confirmation.',
  CHARIOW: 'Paiement en ligne sur la page Chariow — le solde est crédité automatiquement après confirmation serveur.',
};

export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (!auth.authorized) return auth.response!;

  try {
    const config = await getPaymentConfig();

    // BUG-014 : ne renvoyer que les moyens disponibles (activés + configurés),
    // avec leur statut affichable. Les indisponibles sont masqués (les autres
    // restent utilisables).
    const available = config.providers
      .filter((p) => p.configured)
      .map((p) => ({
        id: p.id,
        name: p.name,
        description: PROVIDER_DESCRIPTIONS[p.id],
        status: 'Disponible',
      }));

    return NextResponse.json({
      success: true,
      // Compatibilité ascendante (fournisseur principal = premier activé)
      provider: config.provider,
      providers: available,
      paydunyaConfigured: config.paydunyaConfigured,
      paydunyaStoreName: config.paydunya.storeName,
    });
  } catch (error) {
    console.error('Get payment config error:', error);
    return NextResponse.json(
      { success: false, error: 'Erreur lors de la lecture de la configuration de paiement' },
      { status: 500 }
    );
  }
}
