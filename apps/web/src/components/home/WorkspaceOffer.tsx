'use client';

import { useEffect, useState, useRef } from 'react';
import Link from 'next/link';
import { useAuth } from '@/components/providers/AuthProvider';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/saas-types';
import { openPlans } from '@/lib/plan-picker';
import { useClipActions } from '@/components/clips/useClipActions';
import { recordClipEvent } from '@/components/clips/ClipPreviewActions';
import { VideoPlayer } from '@/components/ui/video-player';

type Offer = { clip?: { id: string; title: string }; next?: string; feedback?: boolean; subject?: string; href?: string; interval?: 'month' | 'year'; kind: 'limit' | 'recover' | 'starter-preview' | 'hd' | 'analysis' | 'channel' | 'trial' | 'trial-active' | 'trial-ended'; creatorId?: string; headline: string; message: string; label: string };

export function WorkspaceOffer({ recoveryOnly = false }: { recoveryOnly?: boolean }) {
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
    void apiRequest<Offer>('/api/v1/billing/offer' + (recoveryOnly ? '?recoveryOnly=1' : ''), { token }).then(({ ok, json }) => {
      if (!active || !ok || !json.data) return;
      setOffer({ ...json.data, workspaceId: id, impression: crypto.randomUUID() });
    }).catch(() => {});
    return () => { active = false; };
  }, [id, token, refresh, recoveryOnly]);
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
        body: { event, placement: offer.kind, origin: 'home', impression: offer.impression, subject: offer.subject }, keepalive: true }).catch(() => null);
      if (event === 'DISMISSED' && offer.feedback) {
        setOffer(null);
        if ((await tracked)?.ok) setFeedback({ workspaceId: offer.workspaceId, impression: offer.impression });
        return;
      }
    }
    if (event === 'CLICKED' && offer.kind === 'recover' && offer.href && /^\/(sources(?:\?upload=1)?|clips\/[-a-zA-Z0-9/]+)$/.test(offer.href)) {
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
  if (offer.kind === 'recover' && offer.clip && token) {
    return <div ref={setNode}><ReadyClip key={offer.workspaceId + offer.clip.id} token={token}
      clip={offer.clip} next={offer.next} dismiss={() => void finish('DISMISSED')}
      clicked={() => { void apiRequest('/api/v1/billing/offer-event', { method: 'POST', token, keepalive: true,
        body: { event: 'CLICKED', placement: 'recover', origin: 'home', impression: offer.impression, subject: offer.subject } }).catch(() => {}); }} /></div>;
  }
  return (
    <div ref={setNode}><Alert action={<div className="flex flex-wrap gap-2">
      {offer.kind !== 'trial-active' && <Button size="sm" disabled={pending} variant="ghost" onClick={() => void finish('DISMISSED')}>Dismiss</Button>}
      <Button size="sm" pending={pending} variant="outline" onClick={() => void finish('CLICKED')}>{offer.label}</Button>
    </div>}>
      <AlertTitle>{offer.headline}</AlertTitle>
      <AlertDescription>{offer.message}
        {offer.href === '/sources?upload=1' && <Link className="ml-2 underline" href="/sources">Review sources</Link>}
      </AlertDescription>
    </Alert></div>
  );
}

export function ReadyClip({ clip, next, token, clicked, dismiss }: {
  clip: { id: string; title: string }; next?: string; token: string; clicked: () => void; dismiss: () => void;
}) {
  const { playing, play, download, busyIds } = useClipActions();
  const [saved, setSaved] = useState(false);
  const played = useRef(false);
  return <section aria-label="Ready to review" className="flex flex-wrap items-center gap-5">
    {playing?.id === clip.id && <div className="aspect-[9/16] w-full max-w-72 overflow-hidden rounded-md">
      <VideoPlayer src={playing.url} autoPlay playsInline aria-label={clip.title} className="h-full w-full"
        onPlay={() => {
          if (played.current) return;
          played.current = true;
          recordClipEvent(token, clip.id, 'PLAYED');
        }} />
    </div>}
    <div className="min-w-0 basis-64 grow space-y-3">
      <h2 className="break-words text-lg font-semibold">{clip.title}</h2>
      <p className="text-sm text-muted-foreground" role="status">{saved ? 'Download started. Choose another clip or start your next recording.' : 'Your clip is ready. Check the captions and framing here.'}</p>
      <div className="flex flex-wrap gap-2">
        {!playing && <Button variant="outline" pending={busyIds.has('play:' + clip.id)} onClick={() => { clicked(); void play(clip); }}>Play clip</Button>}
        {!saved && <Button pending={busyIds.has('dl:' + clip.id)} onClick={async () => {
          if (await download(clip)) { clicked(); setSaved(true); }
        }}>Download</Button>}
        {saved && <Button asChild><Link href={next ? '/clips/' + next : '/clips'}>{next ? 'Next clip' : 'Review clips'}</Link></Button>}
        <Button asChild variant="outline"><Link onClick={clicked} href={'/clips/' + clip.id}>Open clip</Link></Button>
        {saved && <Button asChild variant="outline"><Link href="/sources?upload=1">Next recording</Link></Button>}
        <Button variant="ghost" onClick={dismiss}>Dismiss</Button>
      </div>
      {saved && <details className="text-sm">
        <summary className="cursor-pointer">Reuse your style and schedule the next clip</summary>
        <p className="mt-2">Choose a default look, then open a clip to select an account and posting time. Review the schedule before confirming.</p>
        <p className="mt-2">For recurring shows, automatic clipping watches a channel for new recordings and prepares clips for review.</p>
        <div className="mt-2 flex flex-wrap gap-3">
          <Link className="underline" href="/settings/clips">Clip settings</Link>
          <Link className="underline" href="/creators">Manage channels</Link>
          <Link className="underline" href="/calendar">View calendar</Link>
        </div>
      </details>}
    </div>
  </section>;
}
