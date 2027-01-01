// ---------------------------------------------------------------------------
// Nettoyage des émojis pictographiques du code source (app SOCLINE).
// Conserve : ✓ (U+2713), les flèches (→), la ponctuation et accents français.
// Supprime : tous les pictogrammes émojis + sélecteurs de variation (FE0F),
// ZWJ (200D), keycaps, pictogrammes horloge/sablier.
// Usage : bun run scripts/strip-emojis.ts
// ---------------------------------------------------------------------------
import { readdirSync, readFileSync, writeFileSync, statSync } from 'fs';
import { join } from 'path';

const EMOJI = / ?(?:[\u{1F1E6}-\u{1F1FF}]|[\u{1F300}-\u{1FAFF}]|[\u{2B00}-\u{2BFF}]|[\u{2600}-\u{2712}]|[\u{2714}-\u{27BF}]|[\u{FE0F}]|[\u{200D}]|[\u{20E3}]|[\u{23F0}]|[\u{23F3}]|[\u{231A}]|[\u{231B}]|[\u{2139}]|[\u{2049}]|[\u{203C}])+/gu;

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const s = statSync(p);
    if (s.isDirectory()) {
      if (['node_modules', '.next', 'db', 'scripts'].includes(entry)) continue;
      walk(p, files);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      files.push(p);
    }
  }
  return files;
}

const targets = [...walk('src'), ...readdirSync('.').filter((f) => /^test-.*\.ts$/.test(f))];
let changed = 0;
for (const file of targets) {
  const before = readFileSync(file, 'utf8');
  const after = before.replace(EMOJI, (m) => (m.trim() === '' ? '' : ''));
  // ^ si la correspondance n'est qu'espaces+émojis → vide ; sinon impossible ici.
  if (after !== before) {
    writeFileSync(file, after);
    changed++;
    console.log('nettoyé :', file);
  }
}
console.log(`${changed} fichier(s) modifié(s) sur ${targets.length} analysés`);
