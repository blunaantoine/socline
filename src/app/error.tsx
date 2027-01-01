'use client';

// ---------------------------------------------------------------------------
// Écran d'erreur applicatif (FR) — filet de sécurité.
//
// Pourquoi cet écran existe : après une MISE À JOUR du serveur, un onglet
// resté ouvert (ou un cache navigateur périmé) peut demander des fichiers
// JavaScript de l'ANCIENNE version qui n'existent plus — l'application
// s'arrête alors avec « ChunkLoadError », souvent AU MOMENT d'ouvrir un
// écran précis (ex. le paiement Chariow). Next.js affichait le message brut
// en anglais « Application error: a client-side exception has occurred ».
//
// Comportement :
//   · erreur de bundle périmé → RECHARGEMENT AUTOMATIQUE (une seule fois
//     par minute, pas de boucle) : l'utilisateur ne voit rien ;
//   · autre erreur → écran clair en français + bouton « Récharger ».
// ---------------------------------------------------------------------------

import { useEffect } from 'react';

function isStaleAssetError(error: Error): boolean {
  return /Loading chunk|Loading CSS|ChunkLoadError|Module not found|dynamically imported module|Importing a module script failed/i.test(
    String(error?.message || '')
  );
}

// Une seule auto-réparation par minute (horodatage en session) — jamais de
// boucle de rechargement si l'erreur persiste vraiment.
function canAutoReload(): boolean {
  try {
    const last = Number(sessionStorage.getItem('socline-error-autoreload-at'));
    if (Number.isFinite(last) && Date.now() - last < 60_000) return false;
    sessionStorage.setItem('socline-error-autoreload-at', String(Date.now()));
    return true;
  } catch {
    return false;
  }
}

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    if (isStaleAssetError(error) && canAutoReload()) {
      // Bundle périmé : un rechargement complet charge la nouvelle version.
      window.location.reload();
    }
  }, [error]);

  return (
    <div className="min-h-screen bg-[#FAFAFA] flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-white rounded-2xl shadow-lg p-8 text-center">
        <div className="w-16 h-16 bg-orange-100 rounded-full flex items-center justify-center mx-auto mb-4">
          <svg className="w-8 h-8 text-orange-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M5 19h14a2 2 0 001.84-2.75L13.74 4a2 2 0 00-3.5 0L3.16 16.25A2 2 0 005 19z" />
          </svg>
        </div>
        <h1 className="text-xl font-bold text-[#212121] mb-2">Petit souci technique</h1>
        <p className="text-sm text-[#757575] mb-1">
          Une erreur inattendue s&apos;est produite. Si l&apos;application vient d&apos;être mise à jour,
          un simple rechargement suffit souvent à la corriger.
        </p>
        {error?.digest && (
          <p className="text-xs text-[#BDBDBD] mb-4">Référence : {error.digest}</p>
        )}
        <div className="space-y-2 mt-4">
          <button
            onClick={() => window.location.reload()}
            className="w-full h-12 bg-[#C2410C] hover:bg-[#9A3412] active:scale-95 transition-all text-white font-bold rounded-xl"
          >
            Récharger l&apos;application
          </button>
          <button
            onClick={() => reset()}
            className="w-full h-12 border border-[#E0E0E0] hover:bg-[#FAFAFA] text-[#212121] font-semibold rounded-xl"
          >
            Réessayer
          </button>
        </div>
        <p className="text-xs text-[#BDBDBD] mt-4">
          Si le problème persiste après le rechargement, contactez le support SOCLINE.
        </p>
      </div>
    </div>
  );
}
