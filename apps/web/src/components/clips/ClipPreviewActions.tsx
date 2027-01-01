import { apiRequest } from '@/lib/saas-types';

/** Records that a clip was played or saved, for activation. Never blocks or reports failure: it is only counted. */
export function recordClipEvent(token: string | null, clipId: string, kind: 'PLAYED' | 'DOWNLOADED', lastHd = false, individual = false) {
  if (!token) return Promise.resolve(false);
  return apiRequest<{ lastHdOffer?: boolean; repeatOffer?: boolean }>(`/api/v1/clips/${encodeURIComponent(clipId)}/events`, { method: 'POST', token, body: { kind, ...(individual ? { individual } : {}), ...(lastHd ? { lastHd } : {}) } })
    .then(res => res.ok && (res.json.data?.lastHdOffer === true || res.json.data?.repeatOffer === true)).catch(() => false);
}

const warmed = new Set<string>();
/**
 * Starts making the editor's copy of the recording as soon as someone points at Edit, so the editor usually
 * opens with it ready. Once per clip per page load; the answer is not used and failures are ignored.
 */
export function warmEditor(token: string | null, clipId: string) {
  if (!token || warmed.has(clipId)) return;
  warmed.add(clipId);
  void apiRequest(`/api/v1/clips/${encodeURIComponent(clipId)}/editor?wait=0`, { token }).catch(() => undefined);
}
