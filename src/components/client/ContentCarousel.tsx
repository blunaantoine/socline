'use client';

// ---------------------------------------------------------------------------
// ÉVOLUTIONS 004 / 005 — carrousel de contenus administrables.
//
// Un EMPLACEMENT (slot) précis de l'application affiche les « slides » que
// l'administrateur a publiées pour cet emplacement (table content_slides) :
//   PAYMENT_STEP      → étape de paiement (prestations à découvrir)
//   TRACKING_ACCEPTED / TRACKING_EN_ROUTE / TRACKING_WASHING → suivi de commande
//   HOMEPAGE_CAROUSEL_2, ORDER_HISTORY…
//
// Contraintes du rapport (§ÉVOLUTION-005) respectées :
//   - défilement horizontal DISCRET : ne masque pas la carte, ne gêne ni les
//     notifications ni les actions essentielles ;
//   - aucun blocage : l'absence de slides → composant invisible ;
//   - statistiques d'impressions et de clics remontées au panneau admin.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from 'react';

type Slide = {
  id: string;
  title?: string | null;
  description?: string | null;
  image?: string | null;
  targetUrl?: string | null;
};

export function ContentCarousel({
  slot,
  compact = false,
  className = '',
}: {
  slot: string;
  compact?: boolean;
  className?: string;
}) {
  const [slides, setSlides] = useState<Slide[]>([]);
  const impressionsReported = useRef(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/content-slides?slot=${encodeURIComponent(slot)}`)
      .then((r) => r.json())
      .then((d) => {
        if (cancelled || !d?.success || !Array.isArray(d.slides)) return;
        setSlides(d.slides.filter((s: Slide) => s.image || s.title));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [slot]);

  // Une seule déclaration d'impressions par montage (pas à chaque re-render).
  useEffect(() => {
    if (slides.length === 0 || impressionsReported.current) return;
    impressionsReported.current = true;
    for (const s of slides) {
      fetch(`/api/content-slides/${s.id}/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'impression' }),
      }).catch(() => {});
    }
  }, [slides]);

  if (slides.length === 0) return null;

  const reportClick = (id: string) => {
    fetch(`/api/content-slides/${id}/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'click' }),
    }).catch(() => {});
  };

  return (
    <div
      className={`flex gap-3 overflow-x-auto pb-1 -mx-4 px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${className}`}
      role="complementary"
      aria-label="Contenus et services partenaires"
    >
      {slides.map((s) => {
        const inner = (
          <>
            {s.image && (
              <img
                src={s.image}
                alt={s.title || ''}
                loading="lazy"
                className={`${compact ? 'h-20' : 'h-28'} w-full object-cover rounded-lg bg-[#EEEEEE]`}
              />
            )}
            {s.title && <p className="text-sm font-semibold text-[#212121] mt-1 truncate">{s.title}</p>}
            {s.description && <p className="text-xs text-[#757575] line-clamp-2">{s.description}</p>}
          </>
        );
        const width = compact ? 'w-40' : 'w-56';
        return s.targetUrl ? (
          <a
            key={s.id}
            href={s.targetUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => reportClick(s.id)}
            className={`${width} flex-shrink-0`}
          >
            {inner}
          </a>
        ) : (
          <div key={s.id} className={`${width} flex-shrink-0`}>
            {inner}
          </div>
        );
      })}
    </div>
  );
}
