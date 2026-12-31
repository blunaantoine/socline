'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { useAuthStore, useAppStore } from '@/store';
import { ClientApp } from '@/components/client/ClientApp';
import { WasherApp } from '@/components/washer/WasherApp';
import { AdminPanel } from '@/components/admin/AdminPanel';
import { CompanyApp } from '@/components/company/CompanyApp';
import { AuthScreen } from '@/components/client/AuthScreen';
import { ApkDownloadButton } from '@/components/shared/ApkDownloadButton';
import { Loader2 } from 'lucide-react';

// Custom hook for client-side hydration without useEffect setState
function useHydrated() {
  return useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );
}

export default function SoclineApp() {
  const { isAuthenticated, user, updateUser, logout } = useAuthStore();
  const { currentView, setView } = useAppStore();

  // Check if hydrated from localStorage (client-side only)
  const mounted = useHydrated();

  useEffect(() => {
    if (isAuthenticated && user) {
      const view =
        user.role === 'ADMIN' ? 'admin'
        : user.role === 'WASHER' ? 'washer'
        : user.role === 'COMPANY' ? 'company'
        : 'client';
      setView(view);
    }
  }, [isAuthenticated, user, setView]);

  // Rôle à jour au démarrage : un client invité comme gestionnaire d'entreprise
  // pendant que sa session était ouverte passe à l'espace entreprise sans se
  // reconnecter (le serveur relie aussi les voitures de service en attente).
  const userId = user?.id;
  const userRole = user?.role;
  useEffect(() => {
    if (!isAuthenticated || !userId) return;
    let cancelled = false;
    fetch('/api/auth/me')
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return;
        // BUG-004 : le jeton persisté peut être expiré (JWT 7 j) alors que
        // l'UI croit encore être connectée — TOUTES les opérations
        // authentifiées (dépôts, modifications admin) échouaient alors en
        // « Non authentifié » sans explication. Déconnexion propre immédiate.
        if (data?.valid === false) {
          logout();
          return;
        }
        if (data?.valid && data.user?.role && data.user.role !== userRole) {
          updateUser({ role: data.user.role });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // userRole volontairement exclu : une seule vérification par session/compte.
  }, [isAuthenticated, userId, updateUser, logout]);

  // Show loading screen during hydration
  if (!mounted) {
    return (
      <div className="min-h-dvh bg-[#FF9800] flex items-center justify-center">
        <div className="text-center">
          <img src="/android-chrome-192x192.png" alt="Socline" className="w-28 h-28 mx-auto mb-4 object-contain" />
          <h2 className="text-xl font-bold text-white">Socline</h2>
          <p className="text-white/80 text-sm">Chargement...</p>
          <Loader2 className="w-6 h-6 mx-auto mt-4 text-white animate-spin" />
        </div>
      </div>
    );
  }

  return (
    // Connecté : coque de hauteur fixe (h-dvh) — seule la zone de contenu interne
    // de chaque app défile ; l'en-tête et la barre du bas restent en place et le
    // contenu ne passe jamais sous la barre d'état du téléphone.
    // Non connecté (écrans d'authentification) : défilement normal de la page.
    <div
      className={
        isAuthenticated
          ? 'h-dvh overflow-hidden bg-[#FAFAFA] flex flex-col [&>*]:min-h-0'
          : 'min-h-dvh bg-[#FAFAFA] flex flex-col'
      }
    >
      {!isAuthenticated ? (
        <AuthScreen onComplete={() => {}} />
      ) : (
        <>
          {currentView === 'client' && <ClientApp />}
          {currentView === 'washer' && <WasherApp />}
          {currentView === 'admin' && <AdminPanel />}
          {currentView === 'company' && <CompanyApp />}
        </>
      )}
      <ApkDownloadButton />
      {/* NOTE : Soco (assistant support) est monté dans l'onglet Profil de
          ClientApp et WasherApp — bulle visible uniquement là (demande user). */}
      {/* NOTE : pas de <Toaster> ici — celui de layout.tsx suffit ; deux
          instances montaient DEUX files de toasts et chaque notification
          s'affichait en double (chevauchements perçus comme débordements). */}
    </div>
  );
}
