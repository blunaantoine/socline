// ---------------------------------------------------------------------------
// BUG-008 — rétablissement de l'assistant Soco sur un serveur déployé.
//
// Le SDK z-ai-web-dev-sdk lit UNIQUEMENT un fichier `.z-ai-config`
// (recherche : process.cwd() → $HOME → /etc/.z-ai-config) contenant
// {"baseUrl": "...", "apiKey": "..."} — il n'offre AUCUNE variable
// d'environnement. Sur le VPS, ce fichier n'existe pas : ZAI.create()
// levait une exception à CHAQUE appel → l'assistant répondait 500 en
// boucle (« hors service »).
//
// Ce module comble cet écart SANS toucher au SDK : si les variables
// ZAI_BASE_URL et ZAI_API_KEY sont définies (le .env du VPS, déjà géré par
// deploy/deploy.sh) et qu'aucun fichier de configuration n'est présent, on
// écrit `<cwd>/.z-ai-config` au premier appel, puis on rend la main.
//
// Priorités (la plateforme reste maître) :
//   1. un fichier .z-ai-config déjà présent (sandbox z.ai, /etc) → intact ;
//   2. sinon, env ZAI_BASE_URL + ZAI_API_KEY → fichier créé dans le cwd
//      (répertoire de l'app, accessible en écriture) ;
//   3. rien → on ne crée rien (la route /api/support/chat renvoie alors le
//      diagnostic 503 « assistant non configuré »).
// ---------------------------------------------------------------------------
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';

const CONFIG_FILENAME = '.z-ai-config';

/** Chemins de recherche du SDK (même ordre que loadConfig du SDK). */
function candidatePaths(): string[] {
  const paths: string[] = [];
  try {
    paths.push(join(process.cwd(), CONFIG_FILENAME));
  } catch { /* cwd indisponible */ }
  if (process.env.HOME) paths.push(join(process.env.HOME, CONFIG_FILENAME));
  paths.push(join('/etc', CONFIG_FILENAME));
  return paths;
}

/**
 * Garantit qu'un fichier de configuration SDK existe si les variables
 * d'environnement le permettent. Idempotent, best-effort : ne lève JAMAIS
 * (la route gère l'absence de config avec un message clair).
 */
export function ensureZaiConfigFile(): void {
  try {
    const already = candidatePaths().some((p) => {
      try {
        return existsSync(p);
      } catch {
        return false;
      }
    });
    if (already) return;

    const baseUrl = process.env.ZAI_BASE_URL?.trim();
    const apiKey = process.env.ZAI_API_KEY?.trim();
    if (!baseUrl || !apiKey) return;

    const target = join(process.cwd(), CONFIG_FILENAME);
    writeFileSync(
      target,
      JSON.stringify({ baseUrl, apiKey }, null, 2),
      { encoding: 'utf8', mode: 0o600 } // secret : lecture propriétaire seule
    );
    console.log('[Soco] .z-ai-config généré depuis ZAI_BASE_URL/ZAI_API_KEY →', target);
  } catch (error) {
    console.warn('[Soco] impossible de générer .z-ai-config :', error);
  }
}

/** Diagnostic lisible pour les logs / le support (jamais de secret). */
export function describeZaiConfigState(): {
  configFilePresent: boolean;
  envConfigPresent: boolean;
} {
  const configFilePresent = candidatePaths().some((p) => {
    try {
      return existsSync(p);
    } catch {
      return false;
    }
  });
  return {
    configFilePresent,
    envConfigPresent: Boolean(
      process.env.ZAI_BASE_URL?.trim() && process.env.ZAI_API_KEY?.trim()
    ),
  };
}
