'use client';

// ---------------------------------------------------------------------------
// Dernier filet de sécurité (global-error) — remplace le message brut de
// Next.js « Application error: a client-side exception has occurred ».
//
// Ce composant couvre les erreurs qui remontent JUSQU'À LA RACINE (y compris
// dans la mise en page racine) — c'est lui que l'utilisateur voyait avant
// sous forme de page blanche au message anglais illisible.
//
// Même logique que src/app/error.tsx :
//   · bundle périmé après mise à jour → rechargement automatique (1/min) ;
//   · sinon → écran clair en français + boutons Récharger / Réessayer.
// NOTE : global-error doit rendre ses propres balises <html> et <body>.
// ---------------------------------------------------------------------------

import { useEffect } from 'react';

function isStaleAssetError(error: Error): boolean {
  return /Loading chunk|Loading CSS|ChunkLoadError|Module not found|dynamically imported module|Importing a module script failed/i.test(
    String(error?.message || '')
  );
}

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

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    if (isStaleAssetError(error) && canAutoReload()) {
      window.location.reload();
    }
  }, [error]);

  return (
    <html lang="fr">
      <body style={{ margin: 0, fontFamily: 'system-ui, sans-serif', background: '#FAFAFA' }}>
        <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px' }}>
          <div style={{ maxWidth: '420px', width: '100%', background: '#fff', borderRadius: '16px', boxShadow: '0 4px 24px rgba(0,0,0,0.08)', padding: '32px', textAlign: 'center' }}>
            <div style={{ width: '64px', height: '64px', background: '#FFF3E0', borderRadius: '9999px', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px' }}>
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#F97316" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M5 19h14a2 2 0 001.84-2.75L13.74 4a2 2 0 00-3.5 0L3.16 16.25A2 2 0 005 19z" />
              </svg>
            </div>
            <h1 style={{ fontSize: '20px', fontWeight: 700, color: '#212121', margin: '0 0 8px' }}>Petit souci technique</h1>
            <p style={{ fontSize: '14px', color: '#757575', margin: '0 0 8px' }}>
              Une erreur inattendue s&apos;est produite. Si l&apos;application vient d&apos;être mise à jour,
              un simple rechargement suffit souvent à la corriger.
            </p>
            {error?.digest && (
              <p style={{ fontSize: '12px', color: '#BDBDBD', margin: '0 0 16px' }}>Référence : {error.digest}</p>
            )}
            <button
              onClick={() => window.location.reload()}
              style={{ width: '100%', height: '48px', background: '#C2410C', color: '#fff', fontWeight: 700, border: 'none', borderRadius: '12px', cursor: 'pointer', marginBottom: '8px' }}
            >
              Récharger l&apos;application
            </button>
            <button
              onClick={() => reset()}
              style={{ width: '100%', height: '48px', background: '#fff', color: '#212121', fontWeight: 600, border: '1px solid #E0E0E0', borderRadius: '12px', cursor: 'pointer' }}
            >
              Réessayer
            </button>
            <p style={{ fontSize: '12px', color: '#BDBDBD', marginTop: '16px' }}>
              Si le problème persiste après le rechargement, contactez le support SOCLINE.
            </p>
          </div>
        </div>
      </body>
    </html>
  );
}
