'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/saas-types';
import { openPlans } from '@/lib/plan-picker';

type Offer = { feedback?: boolean; subject?: string; href?: string; interval?: 'month' | 'year'; kind: 'limit' | 'recover' | 'starter-preview' | 'hd' | 'analysis' | 'channel' | 'trial' | 'trial-active' | 'trial-ended'; creatorId?: string; headline: string; message: string; label: string };

export function WorkspaceOffer() {
  const { token, workspace, workspaceRole, notify } = useAuth();
  const [feedback, setFeedback] = useState<{ workspaceId: string; impression: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [offer, setOffer] = useState<(Offer & { workspaceId: string; impression: string }) | null>(null);
  const id = workspaceRole === 'OWNER' && workspace?.planTier === 'FREE' && !workspace.limitsRestricted ? workspace.id : null;
  useEffect(() => {
    setFeedback(null);
    setOffer(null);
    if (!token || !id) return;
    let active = true;
    void apiRequest<Offer>('/api/v1/billing/offer', { token }).then(({ ok, json }) => {
      if (!active || !ok || !json.data) return;
      setOffer({ ...json.data, workspaceId: id, impression: crypto.randomUUID() });
    }).catch(() => {});
    return () => { active = false; };
  }, [id, token, refresh]);
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!node || !token || !offer || offer.workspaceId !== id || offer.kind === 'trial-active') return;
    let visible = false;
    let sent = false;
    const record = () => {
      if (!visible || sent || document.visibilityState !== 'visible') return;
      sent = true;
      void apiRequest('/api/v1/billing/offer-event', { method: 'POST', token,
        body: { event: 'SHOWN', placement: offer.kind, origin: 'home', impression: offer.impression, subject: offer.subject } }).catch(() => {});
    };
    const observer = new IntersectionObserver(([entry]) => { visible = !!entry?.isIntersecting; record(); });
    observer.observe(node);
    document.addEventListener('visibilitychange', record);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', record); };
  }, [node, token, offer, id]);
  if (feedback && feedback.workspaceId === id && token) {
    return <Alert>
      <AlertTitle>What held you back? (optional)</AlertTitle>
      <AlertDescription>
        <span className="flex flex-wrap gap-2">
          {Object.entries({ price: 'Price', quality: 'Clip quality', occasional: 'I rarely clip', features: 'Missing feature', later: 'Timing' })
            .map(([reason, label]) => <Button key={reason} size="sm" variant="outline" onClick={() => {
              setFeedback(null);
              void apiRequest('/api/v1/billing/offer-feedback', { method: 'POST', token,
                body: { impression: feedback.impression, reason } }).catch(() => {});
            }}>{label}</Button>)}
          <Button size="sm" variant="ghost" onClick={() => setFeedback(null)}>Skip</Button>
        </span>
      </AlertDescription>
    </Alert>;
  }
  if (!offer || offer.workspaceId !== id) return null;
  async function finish(event: 'CLICKED' | 'DISMISSED') {
    if (!offer) return;
    if (offer.kind !== 'trial-active') {
      const tracked = apiRequest('/api/v1/billing/offer-event', { method: 'POST', token,
        body: { event, placement: offer.kind, origin: 'home', impression: offer.impression, subject: offer.subject } }).catch(() => null);
      if (event === 'DISMISSED' && offer.feedback) {
        setOffer(null);
        if ((await tracked)?.ok) setFeedback({ workspaceId: offer.workspaceId, impression: offer.impression });
        return;
      }
    }
    if (event === 'CLICKED' && offer.kind === 'recover' && offer.href && /^\/(sources|clips\/[-a-zA-Z0-9/]+)$/.test(offer.href)) {
      window.location.assign(offer.href);
      return;
    }
    if (event === 'CLICKED' && offer.kind === 'starter-preview') {
      setPending(true);
      try {
        const res = await apiRequest<{ checkoutUrl: string }>('/api/v1/billing/starter-preview', {
          method: 'POST', token, body: { interval: offer.interval },
        });
        if (!res.ok || !res.json.data?.checkoutUrl) throw Error();
        window.location.assign(res.json.data.checkoutUrl);
      } catch {
        notify('Test checkout unavailable. No other plan was selected.', 'error');
        setOffer(null);
      } finally { setPending(false); }
      return;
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
    if (event === 'CLICKED' && offer.kind !== 'recover') openPlans({ plan: 'STARTER' });
  }
  return (
    <div ref={setNode}><Alert action={<div className="flex flex-wrap gap-2">
      {offer.kind !== 'trial-active' && <Button size="sm" disabled={pending} variant="ghost" onClick={() => void finish('DISMISSED')}>Dismiss</Button>}
      <Button size="sm" pending={pending} variant="outline" onClick={() => void finish('CLICKED')}>{offer.label}</Button>
    </div>}>
      <AlertTitle>{offer.headline}</AlertTitle>
      <AlertDescription>{offer.message}</AlertDescription>
    </Alert></div>
  );
}
