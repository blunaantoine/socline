// Compression photo côté client — partagée entre l'espace laveur
// (WasherApp) et l'espace station (StationDashboard). Lit le fichier de
// l'appareil photo, réduit à ≤ 900 px de bord et ré-encode en JPEG
// (~100–300 KB) pour que la data URL tienne confortablement en SQLite
// et sur le réseau.
export async function fileToCompressedDataUrl(
  file: File,
  maxSize = 900,
  quality = 0.72
): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('read failed'));
    reader.readAsDataURL(file);
  });

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('decode failed'));
      image.src = dataUrl;
    });
    const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', quality);
  } catch {
    // If decoding fails (exotic format), send the original file as-is.
    return dataUrl;
  }
}
