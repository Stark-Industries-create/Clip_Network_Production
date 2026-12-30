'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/saas-types';
import { openPlans } from '@/lib/plan-picker';

type Offer = { kind: 'hd' | 'analysis' | 'channel' | 'trial' | 'trial-active' | 'trial-ended'; creatorId?: string; headline: string; message: string; label: string };

export function WorkspaceOffer() {
  const { token, workspace, workspaceRole, notify } = useAuth();
  const [pending, setPending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [offer, setOffer] = useState<(Offer & { workspaceId: string }) | null>(null);
  const id = workspaceRole === 'OWNER' && workspace?.planTier === 'FREE' && !workspace.limitsRestricted ? workspace.id : null;
  useEffect(() => {
    setOffer(null);
    if (!token || !id) return;
    let active = true;
    void apiRequest<Offer>('/api/v1/billing/offer', { token }).then(({ ok, json }) => {
      if (!active || !ok || !json.data) return;
      setOffer({ ...json.data, workspaceId: id });
      if (json.data.kind === 'trial-active') return;
      void apiRequest('/api/v1/billing/offer-event', { method: 'POST', token,
        body: { event: 'SHOWN', placement: json.data.kind } }).catch(() => {});
    }).catch(() => {});
    return () => { active = false; };
  }, [id, token, refresh]);
  if (!offer || offer.workspaceId !== id) return null;
  async function finish(event: 'CLICKED' | 'DISMISSED') {
    if (!offer) return;
    if (offer.kind !== 'trial-active') {
      void apiRequest('/api/v1/billing/offer-event', { method: 'POST', token,
        body: { event, placement: offer.kind } }).catch(() => {});
    }
    if (event === 'CLICKED' && offer.creatorId && (offer.kind === 'trial' || offer.kind === 'trial-active')) {
      const action = offer.kind === 'trial' ? 'start' : 'stop';
      setPending(true);
      try {
        const res = await apiRequest('/api/v1/billing/automation-trial', {
          method: 'POST', token, body: { action, creatorId: offer.creatorId },
        });
        if (!res.ok) throw Error();
        notify(action === 'start' ? 'Automatic clipping preview started.' : 'Automatic clipping preview stopped.', 'success');
        setOffer(null);
        setRefresh(value => value + 1);
      } catch { notify('Could not update your preview. Try again.', 'error'); }
      finally { setPending(false); }
      return;
    }
    setOffer(null);
    if (event === 'CLICKED') openPlans({ plan: 'STARTER' });
  }
  return (
    <Alert action={<div className="flex flex-wrap gap-2">
      {offer.kind !== 'trial-active' && <Button size="sm" disabled={pending} variant="ghost" onClick={() => void finish('DISMISSED')}>Dismiss</Button>}
      <Button size="sm" pending={pending} variant="outline" onClick={() => void finish('CLICKED')}>{offer.label}</Button>
    </div>}>
      <AlertTitle>{offer.headline}</AlertTitle>
      <AlertDescription>{offer.message}</AlertDescription>
    </Alert>
  );
}
