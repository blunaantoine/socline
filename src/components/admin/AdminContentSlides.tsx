'use client';

// ---------------------------------------------------------------------------
// ÉVOLUTIONS 003 / 004 / 005 — interface d'administration des contenus
// (carrousels de l'accueil, carrousel de l'étape de paiement, espaces
// publicitaires du suivi de commande).
//
// S'appuie sur l'API /api/admin/content-slides (GET/POST/PATCH/DELETE) déjà
// en place et testée. Fonctions couvertes (exigences du rapport) :
//   · créer / modifier / supprimer des slides ;
//   · importer une image (upload de fichier → data URL, ou chemin/URL) ;
//   · titres, descriptions, liens de redirection ;
//   · activer / désactiver un élément ;
//   · ordre d'affichage (tri) par emplacement ;
//   · périodes de diffusion (dates de début / fin) ;
//   · statistiques d'impressions et de clics par slide.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Pencil, Trash2, Eye, EyeOff, GripVertical, Image as ImageIcon, Loader2, ArrowLeft, BarChart3 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { toast } from 'sonner';

type Slide = {
  id: string;
  slot: string;
  title: string | null;
  description: string | null;
  image: string | null;
  targetUrl: string | null;
  isActive: boolean;
  sortOrder: number;
  startDate: string | null;
  endDate: string | null;
  impressions: number;
  clicks: number;
  createdAt: string;
};

type SlotDef = { id: string; label: string; hint: string };

const SLOTS: SlotDef[] = [
  { id: 'HOMEPAGE_CAROUSEL_2', label: 'Accueil — 2ᵉ carrousel', hint: 'Après « Laveurs disponibles » (ÉVOL-003)' },
  { id: 'PAYMENT_STEP', label: 'Étape de paiement', hint: 'Prestations à découvrir avant de payer (ÉVOL-004)' },
  { id: 'TRACKING_ACCEPTED', label: 'Suivi — après acceptation', hint: 'Promotions des stations (ÉVOL-005)' },
  { id: 'TRACKING_EN_ROUTE', label: 'Suivi — pendant le déplacement', hint: 'Accessoires et produits automobiles' },
  { id: 'TRACKING_WASHING', label: 'Suivi — pendant le lavage', hint: 'Services complémentaires' },
  { id: 'TRACKING_DONE', label: 'Suivi — après le lavage', hint: 'Fidélisation et réductions' },
  { id: 'ORDER_HISTORY', label: 'Historique des commandes', hint: 'Offres des partenaires' },
];

const EMPTY_FORM = {
  title: '',
  description: '',
  image: '',
  targetUrl: '',
  isActive: true,
  sortOrder: 0,
  startDate: '',
  endDate: '',
};

export function AdminContentSlides() {
  const [slides, setSlides] = useState<Slide[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [selectedSlot, setSelectedSlot] = useState<string | null>(null);
  const [editing, setEditing] = useState<Slide | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [isSaving, setIsSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const fetchSlides = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await fetch('/api/admin/content-slides');
      const data = await res.json().catch(() => null);
      if (data?.success) setSlides(data.slides || []);
    } catch {
      toast.error('Erreur de connexion');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchSlides();
  }, [fetchSlides]);

  const openCreate = () => {
    setEditing(null);
    setForm({ ...EMPTY_FORM, sortOrder: slides.filter((s) => s.slot === selectedSlot).length });
    setShowForm(true);
  };

  const openEdit = (slide: Slide) => {
    setEditing(slide);
    setForm({
      title: slide.title || '',
      description: slide.description || '',
      image: slide.image || '',
      targetUrl: slide.targetUrl || '',
      isActive: slide.isActive,
      sortOrder: slide.sortOrder,
      startDate: slide.startDate ? slide.startDate.slice(0, 10) : '',
      endDate: slide.endDate ? slide.endDate.slice(0, 10) : '',
    });
    setShowForm(true);
  };

  // Import d'image locale → data URL (même mécanique que les promotions).
  const handleFile = (file: File) => {
    if (file.size > 1.5 * 1024 * 1024) {
      toast.error('Image trop lourde (max ~1,5 Mo)');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setForm((f) => ({ ...f, image: String(reader.result || '') }));
    reader.readAsDataURL(file);
  };

  const handleSave = async () => {
    if (!selectedSlot) {
      toast.error('Choisissez d\'abord un emplacement');
      return;
    }
    if (!form.image && !form.title) {
      toast.error('Une image ou un titre est requis');
      return;
    }
    setIsSaving(true);
    try {
      const payload = {
        slot: selectedSlot,
        title: form.title,
        description: form.description,
        image: form.image,
        targetUrl: form.targetUrl,
        isActive: form.isActive,
        sortOrder: form.sortOrder,
        startDate: form.startDate || null,
        endDate: form.endDate || null,
      };
      const res = await fetch('/api/admin/content-slides', {
        method: editing ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(editing ? { id: editing.id, ...payload } : payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        toast.error(data?.error || 'Erreur lors de l\'enregistrement');
        return;
      }
      toast.success(editing ? 'Contenu modifié ✅' : 'Contenu publié ✅');
      setShowForm(false);
      setEditing(null);
      fetchSlides();
    } catch {
      toast.error('Erreur de connexion');
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggle = async (slide: Slide) => {
    const res = await fetch('/api/admin/content-slides', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: slide.id, isActive: !slide.isActive }),
    });
    const data = await res.json().catch(() => null);
    if (data?.success) {
      setSlides((prev) => prev.map((s) => (s.id === slide.id ? { ...s, isActive: !s.isActive } : s)));
      toast.success(slide.isActive ? 'Contenu masqué' : 'Contenu activé ✅');
    } else {
      toast.error(data?.error || 'Erreur');
    }
  };

  const handleDelete = async (slide: Slide) => {
    if (!window.confirm(`Supprimer « ${slide.title || 'ce contenu'} » ?`)) return;
    const res = await fetch(`/api/admin/content-slides?id=${slide.id}`, { method: 'DELETE' });
    const data = await res.json().catch(() => null);
    if (data?.success) {
      setSlides((prev) => prev.filter((s) => s.id !== slide.id));
      toast.success('Contenu supprimé');
    } else {
      toast.error(data?.error || 'Erreur');
    }
  };

  const move = async (slide: Slide, dir: -1 | 1) => {
    const siblings = slides
      .filter((s) => s.slot === slide.slot)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));
    const idx = siblings.findIndex((s) => s.id === slide.id);
    const swap = siblings[idx + dir];
    if (!swap) return;
    await Promise.all([
      fetch('/api/admin/content-slides', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: slide.id, sortOrder: swap.sortOrder }),
      }),
      fetch('/api/admin/content-slides', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: swap.id, sortOrder: slide.sortOrder }),
      }),
    ]);
    fetchSlides();
  };

  // ---------- Vue emplacements ----------
  if (!selectedSlot) {
    const countFor = (slot: string) => slides.filter((s) => s.slot === slot).length;
    const statsFor = (slot: string) =>
      slides
        .filter((s) => s.slot === slot)
        .reduce((acc, s) => ({ imp: acc.imp + s.impressions, clic: acc.clic + s.clicks }), { imp: 0, clic: 0 });
    return (
      <section className="p-4 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-semibold text-lg text-ink">Contenus & Publicités</h2>
            <p className="text-sm text-soft">Carrousels et espaces publicitaires de l&apos;application.</p>
          </div>
        </div>
        {SLOTS.map((slot) => {
          const st = statsFor(slot.id);
          return (
            <button
              key={slot.id}
              onClick={() => setSelectedSlot(slot.id)}
              className="w-full text-left p-4 rounded-card border border-line bg-surface hover:bg-app transition-colors flex items-center gap-3"
            >
              <div className="w-10 h-10 rounded-full bg-[#FF9800]/15 text-[#C2410C] grid place-items-center flex-shrink-0">
                <ImageIcon className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-semibold text-ink">{slot.label}</p>
                <p className="text-xs text-soft">{slot.hint}</p>
                <p className="text-xs text-soft mt-0.5">
                  {countFor(slot.id)} contenu{countFor(slot.id) > 1 ? 's' : ''} publié{countFor(slot.id) > 1 ? 's' : ''}
                  {st.imp > 0 && ` · ${st.imp.toLocaleString('fr-FR')} impressions · ${st.clic.toLocaleString('fr-FR')} clics`}
                </p>
              </div>
              <span className="text-soft">→</span>
            </button>
          );
        })}
      </section>
    );
  }

  const slotDef = SLOTS.find((s) => s.id === selectedSlot)!;
  const list = slides
    .filter((s) => s.slot === selectedSlot)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt));

  return (
    <section className="p-4 space-y-4">
      <div className="flex items-center gap-2">
        <button
          onClick={() => { setSelectedSlot(null); setShowForm(false); setEditing(null); }}
          className="w-10 h-10 -ml-2 rounded-full flex items-center justify-center hover:bg-app"
          aria-label="Retour aux emplacements"
        >
          <ArrowLeft className="w-5 h-5 text-ink" />
        </button>
        <div className="flex-1 min-w-0">
          <h2 className="font-semibold text-lg text-ink truncate">{slotDef.label}</h2>
          <p className="text-xs text-soft">{slotDef.hint}</p>
        </div>
        <Button onClick={openCreate} className="bg-[#C2410C] hover:bg-[#9A3412] text-white">
          <Plus className="w-4 h-4 mr-1" /> Publier
        </Button>
      </div>

      {/* Formulaire création / édition */}
      {showForm && (
        <div className="p-4 rounded-card border border-line bg-surface space-y-3">
          <h3 className="font-semibold text-ink">{editing ? 'Modifier le contenu' : 'Nouveau contenu'}</h3>
          <div>
            <label className="text-xs font-medium text-soft">Titre</label>
            <input
              value={form.title}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              placeholder="Ex : Nettoyage intérieur premium"
              className="w-full mt-1 h-10 px-3 rounded-lg border border-line bg-white text-ink"
            />
          </div>
          <div>
            <label className="text-xs font-medium text-soft">Description</label>
            <textarea
              value={form.description}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              rows={2}
              className="w-full mt-1 px-3 py-2 rounded-lg border border-line bg-white text-ink"
            />
          </div>
          <div>
            <label className="text-xs font-medium text-soft">Image (fichier, ou chemin / URL)</label>
            <div className="flex gap-2 mt-1">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => e.target.files?.[0] && handleFile(e.target.files[0])}
              />
              <Button variant="outline" className="h-10" onClick={() => fileInputRef.current?.click()}>
                <ImageIcon className="w-4 h-4 mr-1" /> Importer
              </Button>
              <input
                value={form.image}
                onChange={(e) => setForm((f) => ({ ...f, image: e.target.value }))}
                placeholder="/carousel/mon-image.png ou https://…"
                className="flex-1 h-10 px-3 rounded-lg border border-line bg-white text-ink text-sm"
              />
            </div>
            {form.image && (
              <img src={form.image} alt="Aperçu" className="mt-2 h-28 w-full object-cover rounded-lg bg-app" />
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-soft">Lien de redirection (facultatif)</label>
              <input
                value={form.targetUrl}
                onChange={(e) => setForm((f) => ({ ...f, targetUrl: e.target.value }))}
                placeholder="https://…"
                className="w-full mt-1 h-10 px-3 rounded-lg border border-line bg-white text-ink text-sm"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-soft">Ordre d&apos;affichage</label>
              <input
                type="number"
                value={form.sortOrder}
                onChange={(e) => setForm((f) => ({ ...f, sortOrder: parseInt(e.target.value) || 0 }))}
                className="w-full mt-1 h-10 px-3 rounded-lg border border-line bg-white text-ink text-sm"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-soft">Début de diffusion (facultatif)</label>
              <input
                type="date"
                value={form.startDate}
                onChange={(e) => setForm((f) => ({ ...f, startDate: e.target.value }))}
                className="w-full mt-1 h-10 px-3 rounded-lg border border-line bg-white text-ink text-sm"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-soft">Fin de diffusion (facultatif)</label>
              <input
                type="date"
                value={form.endDate}
                onChange={(e) => setForm((f) => ({ ...f, endDate: e.target.value }))}
                className="w-full mt-1 h-10 px-3 rounded-lg border border-line bg-white text-ink text-sm"
              />
            </div>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm text-ink">Contenu actif (visible dans l&apos;app)</span>
            <Switch checked={form.isActive} onCheckedChange={(v) => setForm((f) => ({ ...f, isActive: v }))} />
          </div>
          <div className="flex gap-2 pt-1">
            <Button variant="outline" className="flex-1" onClick={() => { setShowForm(false); setEditing(null); }} disabled={isSaving}>
              Annuler
            </Button>
            <Button className="flex-1 bg-[#C2410C] hover:bg-[#9A3412] text-white" onClick={handleSave} disabled={isSaving}>
              {isSaving && <Loader2 className="w-4 h-4 mr-1 animate-spin" />}
              {editing ? 'Enregistrer' : 'Publier'}
            </Button>
          </div>
        </div>
      )}

      {/* Liste des slides de l'emplacement */}
      {isLoading ? (
        <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-soft" /></div>
      ) : list.length === 0 ? (
        <p className="text-sm text-soft text-center py-8">Aucun contenu publié pour cet emplacement.</p>
      ) : (
        <div className="space-y-2">
          {list.map((slide, i) => (
            <div key={slide.id} className="p-3 rounded-card border border-line bg-surface flex items-center gap-3">
              <div className="flex flex-col items-center">
                <button onClick={() => move(slide, -1)} disabled={i === 0} className="p-0.5 disabled:opacity-30" aria-label="Monter">
                  <GripVertical className="w-4 h-4 rotate-180 text-soft" />
                </button>
                <button onClick={() => move(slide, 1)} disabled={i === list.length - 1} className="p-0.5 disabled:opacity-30" aria-label="Descendre">
                  <GripVertical className="w-4 h-4 text-soft" />
                </button>
              </div>
              {slide.image ? (
                <img src={slide.image} alt="" className="w-20 h-14 object-cover rounded-lg bg-app flex-shrink-0" />
              ) : (
                <div className="w-20 h-14 rounded-lg bg-app grid place-items-center flex-shrink-0">
                  <ImageIcon className="w-5 h-5 text-soft" />
                </div>
              )}
              <div className="flex-1 min-w-0">
                <p className="font-medium text-ink truncate">{slide.title || '(sans titre)'}</p>
                <p className="text-xs text-soft truncate">{slide.description || slide.targetUrl || '—'}</p>
                <p className="text-[11px] text-soft mt-0.5 flex items-center gap-1">
                  <BarChart3 className="w-3 h-3" />
                  {slide.impressions.toLocaleString('fr-FR')} impressions · {slide.clicks.toLocaleString('fr-FR')} clics
                  {slide.startDate && ` · du ${slide.startDate.slice(0, 10)}`}
                  {slide.endDate && ` au ${slide.endDate.slice(0, 10)}`}
                </p>
              </div>
              <div className="flex items-center gap-1">
                <button onClick={() => handleToggle(slide)} aria-label={slide.isActive ? 'Masquer' : 'Activer'} className="p-2 rounded-full hover:bg-app">
                  {slide.isActive ? <Eye className="w-4 h-4 text-[#2E7D32]" /> : <EyeOff className="w-4 h-4 text-soft" />}
                </button>
                <button onClick={() => openEdit(slide)} aria-label="Modifier" className="p-2 rounded-full hover:bg-app">
                  <Pencil className="w-4 h-4 text-soft" />
                </button>
                <button onClick={() => handleDelete(slide)} aria-label="Supprimer" className="p-2 rounded-full hover:bg-app">
                  <Trash2 className="w-4 h-4 text-red-500" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
