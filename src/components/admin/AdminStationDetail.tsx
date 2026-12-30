'use client';

// ---------------------------------------------------------------------------
// BUG-002 — Fiche détaillée d'une station partenaire pour l'administration.
// Consultation ET modification : infos générales, responsable (validation /
// rejet via les actions existantes), services et tarifs (ajout, modification,
// activation, suppression), activation de la station.
//
// Routes consommées :
//   GET    /api/admin/stations/[id]              → fiche complète
//   PATCH  /api/admin/stations/[id]              → infos générales / responsable
//   PATCH  /api/admin/stations (stationId, action) → verify-owner / reject-owner / toggle-active
//   POST   /api/stations/[id]/services           → création (admin autorisé)
//   PATCH  /api/services/[id]                    → modification / activation
//   DELETE /api/services/[id]                    → suppression
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useState } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  ArrowLeft, Loader2, Save, Plus, Pencil, Trash2, Phone, CheckCircle, XCircle, Store,
} from 'lucide-react';
import { toast } from 'sonner';
import { parseJsonResponse } from '@/lib/json-helper';

interface AdminStationDetailProps {
  stationId: string;
  onBack: () => void;
  onRefresh: () => void;
  onAction: (stationId: string, action: 'toggle-active' | 'verify-owner' | 'reject-owner') => void;
}

const EMPTY_SERVICE_FORM = {
  name: '',
  description: '',
  price: '',
  duration: '45',
  category: 'standard',
  coverage: 'FULL',
};

export function AdminStationDetail({ stationId, onBack, onRefresh, onAction }: AdminStationDetailProps) {
  const [station, setStation] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [form, setForm] = useState<any>(null);

  // Service en cours d'édition / création / suppression
  const [editingService, setEditingService] = useState<any>(null);
  const [serviceForm, setServiceForm] = useState<any>(EMPTY_SERVICE_FORM);
  const [isSavingService, setIsSavingService] = useState(false);
  const [deletingService, setDeletingService] = useState<any>(null);
  const [showAddService, setShowAddService] = useState(false);

  const fetchDetail = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await fetch(`/api/admin/stations/${stationId}`);
      const data = await parseJsonResponse<any>(res);
      if (data?.success && data.station) {
        setStation(data.station);
        setForm((prev: any) => prev ?? {
          name: data.station.name ?? '',
          description: data.station.description ?? '',
          address: data.station.address ?? '',
          phone: data.station.phone ?? '',
          email: data.station.email ?? '',
          latitude: data.station.latitude ?? '',
          longitude: data.station.longitude ?? '',
          isActive: data.station.isActive ?? true,
        });
      } else {
        toast.error(data?.error || 'Station introuvable');
        onBack();
      }
    } catch {
      toast.error('Erreur de connexion');
    } finally {
      setIsLoading(false);
    }
  }, [stationId, onBack]);

  useEffect(() => {
    fetchDetail();
  }, [fetchDetail]);

  const handleSaveInfos = async () => {
    if (!form?.name?.trim() || !form?.address?.trim()) {
      toast.error('Nom et adresse sont obligatoires');
      return;
    }
    setIsSaving(true);
    try {
      const res = await fetch(`/api/admin/stations/${stationId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name,
          description: form.description,
          address: form.address,
          phone: form.phone,
          email: form.email,
          ...(form.latitude !== '' && form.latitude != null ? { latitude: Number(form.latitude) } : {}),
          ...(form.longitude !== '' && form.longitude != null ? { longitude: Number(form.longitude) } : {}),
          isActive: form.isActive,
        }),
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.success) {
        toast.success('Informations de la station enregistrées');
        await fetchDetail();
        onRefresh();
      } else {
        toast.error(data?.error || 'Erreur lors de l\u2019enregistrement');
      }
    } catch {
      toast.error('Erreur de connexion');
    } finally {
      setIsSaving(false);
    }
  };

  const openEditService = (svc: any) => {
    setEditingService(svc);
    setServiceForm({
      name: svc.name,
      description: svc.description ?? '',
      price: String(svc.price),
      duration: String(svc.duration),
      category: svc.category ?? 'standard',
      coverage: svc.coverage ?? 'FULL',
    });
  };

  const handleSaveService = async () => {
    const price = Number(serviceForm.price);
    const duration = Number(serviceForm.duration);
    if (!serviceForm.name?.trim() || !Number.isFinite(price) || price < 0 || !Number.isFinite(duration) || duration <= 0) {
      toast.error('Nom, prix et durée (minutes) valides requis');
      return;
    }
    setIsSavingService(true);
    try {
      const res = await fetch(`/api/services/${editingService.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: serviceForm.name,
          description: serviceForm.description || null,
          price,
          duration,
          category: serviceForm.category,
          coverage: serviceForm.coverage,
        }),
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.success) {
        toast.success('Service modifié');
        setEditingService(null);
        await fetchDetail();
      } else {
        toast.error(data?.error || 'Erreur lors de la modification');
      }
    } catch {
      toast.error('Erreur de connexion');
    } finally {
      setIsSavingService(false);
    }
  };

  const handleToggleService = async (svc: any) => {
    try {
      const res = await fetch(`/api/services/${svc.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !svc.isActive }),
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.success) {
        toast.success(svc.isActive ? 'Service désactivé' : 'Service activé');
        await fetchDetail();
      } else {
        toast.error(data?.error || 'Erreur');
      }
    } catch {
      toast.error('Erreur de connexion');
    }
  };

  const handleDeleteService = async () => {
    if (!deletingService) return;
    try {
      const res = await fetch(`/api/services/${deletingService.id}`, { method: 'DELETE' });
      const data = await parseJsonResponse<any>(res);
      if (data?.success) {
        toast.success('Service supprimé');
        setDeletingService(null);
        await fetchDetail();
      } else {
        toast.error(data?.error || 'Erreur lors de la suppression');
      }
    } catch {
      toast.error('Erreur de connexion');
    }
  };

  const handleAddService = async () => {
    const price = Number(serviceForm.price);
    const duration = Number(serviceForm.duration);
    if (!serviceForm.name?.trim() || !Number.isFinite(price) || price < 0 || !Number.isFinite(duration) || duration <= 0) {
      toast.error('Nom, prix et durée (minutes) valides requis');
      return;
    }
    setIsSavingService(true);
    try {
      const res = await fetch(`/api/stations/${stationId}/services`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: serviceForm.name,
          description: serviceForm.description || null,
          price,
          duration,
          category: serviceForm.category,
          coverage: serviceForm.coverage,
        }),
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.success) {
        toast.success('Service ajouté à la station');
        setShowAddService(false);
        setServiceForm(EMPTY_SERVICE_FORM);
        await fetchDetail();
        onRefresh();
      } else {
        toast.error(data?.error || 'Erreur lors de la création');
      }
    } catch {
      toast.error('Erreur de connexion');
    } finally {
      setIsSavingService(false);
    }
  };

  if (isLoading || !form) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="w-8 h-8 animate-spin text-brand-ink" />
      </div>
    );
  }

  const owner = station?.owner;
  const ownerVerified = owner?.washer?.isVerified ?? false;
  const services: any[] = station?.services ?? [];

  return (
    <div className="space-y-4">
      {/* En-tête + retour */}
      <div className="flex items-center gap-3">
        <Button variant="outline" size="sm" onClick={onBack}>
          <ArrowLeft className="w-4 h-4 mr-1" />
          Retour à la liste
        </Button>
        <h3 className="text-section font-bold text-ink flex items-center gap-2">
          <Store className="w-5 h-5 text-brand-ink" />
          {station?.name}
        </h3>
        <Badge className={station?.isActive ? 'bg-success/10 text-success' : 'bg-danger/5 text-danger'}>
          {station?.isActive ? 'Active' : 'Désactivée'}
        </Badge>
      </div>

      {/* Informations générales (modifiables) */}
      <Card>
        <CardContent className="p-4 space-y-3">
          <h4 className="text-body font-semibold text-ink">Informations générales</h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-soft">Nom</label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div>
              <label className="text-xs text-soft">Adresse</label>
              <Input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
            </div>
            <div>
              <label className="text-xs text-soft">Téléphone</label>
              <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </div>
            <div>
              <label className="text-xs text-soft">Email</label>
              <Input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </div>
            <div>
              <label className="text-xs text-soft">Latitude</label>
              <Input value={form.latitude} onChange={(e) => setForm({ ...form, latitude: e.target.value })} />
            </div>
            <div>
              <label className="text-xs text-soft">Longitude</label>
              <Input value={form.longitude} onChange={(e) => setForm({ ...form, longitude: e.target.value })} />
            </div>
          </div>
          <div>
            <label className="text-xs text-soft">Description</label>
            <Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" onClick={handleSaveInfos} disabled={isSaving}>
              {isSaving ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Save className="w-4 h-4 mr-1" />}
              Enregistrer
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => onAction(stationId, 'toggle-active')}
              className={station?.isActive ? 'text-danger' : 'text-success'}
            >
              {station?.isActive ? 'Désactiver la station' : 'Activer la station'}
            </Button>
            <span className="text-xs text-soft">
              {station?._count?.orders ?? 0} commande(s) · {station?._count?.washers ?? 0} laveur(s)
            </span>
          </div>
        </CardContent>
      </Card>

      {/* Responsable */}
      <Card>
        <CardContent className="p-4 space-y-2">
          <h4 className="text-body font-semibold text-ink">Responsable</h4>
          {owner ? (
            <>
              <p className="text-sm text-ink font-medium">{owner.name}</p>
              {owner.phone && (
                <p className="text-xs text-soft flex items-center gap-1">
                  <Phone className="w-3 h-3" /> +228 {owner.phone}
                </p>
              )}
              <div className="flex items-center gap-2 flex-wrap">
                <Badge className={ownerVerified ? 'bg-success/10 text-success' : 'bg-brand-wash text-brand-ink'}>
                  {ownerVerified ? 'Compte vérifié' : 'En attente de validation'}
                </Badge>
                {!owner.isActive && <Badge className="bg-danger/5 text-danger">Compte désactivé</Badge>}
              </div>
              <div className="flex gap-2 pt-1">
                {!ownerVerified ? (
                  <>
                    <Button size="sm" onClick={() => onAction(stationId, 'verify-owner')} className="bg-brand-ink hover:bg-brand-ink-strong text-white">
                      <CheckCircle className="w-4 h-4 mr-1" /> Valider
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => onAction(stationId, 'reject-owner')} className="text-danger">
                      <XCircle className="w-4 h-4 mr-1" /> Rejeter
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="outline" onClick={() => onAction(stationId, 'reject-owner')} className="text-danger">
                    <XCircle className="w-4 h-4 mr-1" /> Retirer la validation
                  </Button>
                )}
              </div>
            </>
          ) : (
            <p className="text-sm text-soft">Aucun compte responsable rattaché (station orpheline).</p>
          )}
        </CardContent>
      </Card>

      {/* Services et tarifs */}
      <Card>
        <CardContent className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-body font-semibold text-ink">
              Services et tarifs ({services.length})
            </h4>
            <Button
              size="sm"
              onClick={() => {
                setServiceForm(EMPTY_SERVICE_FORM);
                setShowAddService(true);
              }}
            >
              <Plus className="w-4 h-4 mr-1" /> Ajouter un service
            </Button>
          </div>
          {services.length === 0 ? (
            <p className="text-sm text-soft">
              Aucun service configuré — la station n'est pas proposée aux clients tant
              qu'aucun service actif n'existe.
            </p>
          ) : (
            <div className="space-y-2">
              {services.map((svc) => (
                <div key={svc.id} className="flex items-center gap-3 rounded-lg border border-line bg-app p-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-semibold text-ink">{svc.name}</p>
                      <Badge className={svc.isActive ? 'bg-success/10 text-success' : 'bg-app text-soft'}>
                        {svc.isActive ? 'Actif' : 'Inactif'}
                      </Badge>
                    </div>
                    <p className="text-xs text-soft">
                      {svc.price.toLocaleString('fr-FR')} F · {svc.duration} min · {svc.coverage === 'EXTERIOR' ? 'Extérieur' : 'Complet'}
                    </p>
                  </div>
                  <Button size="sm" variant="outline" onClick={() => openEditService(svc)}>
                    <Pencil className="w-4 h-4" />
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => handleToggleService(svc)}>
                    {svc.isActive ? 'Désactiver' : 'Activer'}
                  </Button>
                  <Button size="sm" variant="outline" className="text-danger" onClick={() => setDeletingService(svc)}>
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </div>
              ))}
            </div>
          )}
          <p className="text-xs text-soft">
            Les modifications de tarifs sont automatiquement répercutées dans le parcours de
            réservation client (les prix sont recalculés côté serveur à chaque commande).
          </p>
        </CardContent>
      </Card>

      {/* Dialog : modification d'un service */}
      <Dialog open={!!editingService} onOpenChange={(open) => !open && setEditingService(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Modifier le service</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <label className="text-xs text-soft">Nom</label>
              <Input value={serviceForm.name} onChange={(e) => setServiceForm({ ...serviceForm, name: e.target.value })} />
            </div>
            <div>
              <label className="text-xs text-soft">Description</label>
              <Input value={serviceForm.description} onChange={(e) => setServiceForm({ ...serviceForm, description: e.target.value })} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-soft">Prix (XOF)</label>
                <Input value={serviceForm.price} onChange={(e) => setServiceForm({ ...serviceForm, price: e.target.value })} />
              </div>
              <div>
                <label className="text-xs text-soft">Durée (min)</label>
                <Input value={serviceForm.duration} onChange={(e) => setServiceForm({ ...serviceForm, duration: e.target.value })} />
              </div>
            </div>
            <Button className="w-full" onClick={handleSaveService} disabled={isSavingService}>
              {isSavingService ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Save className="w-4 h-4 mr-1" />}
              Enregistrer
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Dialog : ajout d'un service */}
      <Dialog open={showAddService} onOpenChange={setShowAddService}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Ajouter un service à la station</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <label className="text-xs text-soft">Nom</label>
              <Input value={serviceForm.name} onChange={(e) => setServiceForm({ ...serviceForm, name: e.target.value })} />
            </div>
            <div>
              <label className="text-xs text-soft">Description</label>
              <Input value={serviceForm.description} onChange={(e) => setServiceForm({ ...serviceForm, description: e.target.value })} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-soft">Prix (XOF)</label>
                <Input value={serviceForm.price} onChange={(e) => setServiceForm({ ...serviceForm, price: e.target.value })} />
              </div>
              <div>
                <label className="text-xs text-soft">Durée (min)</label>
                <Input value={serviceForm.duration} onChange={(e) => setServiceForm({ ...serviceForm, duration: e.target.value })} />
              </div>
            </div>
            <Button className="w-full" onClick={handleAddService} disabled={isSavingService}>
              {isSavingService ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Plus className="w-4 h-4 mr-1" />}
              Ajouter
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Dialog : confirmation de suppression */}
      <Dialog open={!!deletingService} onOpenChange={(open) => !open && setDeletingService(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Supprimer ce service ?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-soft">
            « {deletingService?.name} » sera définitivement supprimé du catalogue de la station.
            Les commandes passées conservent leur historique.
          </p>
          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" onClick={() => setDeletingService(null)}>
              Annuler
            </Button>
            <Button className="flex-1 bg-danger hover:bg-danger/90 text-white" onClick={handleDeleteService}>
              <Trash2 className="w-4 h-4 mr-1" /> Supprimer
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
