import { afterEach, describe, expect, it, vi } from 'vitest';
import { framingCacheVersion } from '../engines/editing/render-clip.js';
import { classify, type Signals } from '../services/growth-segments.js';
import { hasRoomFor } from '../services/worker-pool.js';
import { outputBatch } from '../engines/editing/output-batch.js';

const base: Signals = { ready: true, submitted: true, played: true, failed: false,
  checkout: false, hd: false, analysis: false, near: false, automation: false,
  repeated: false, downloads: 0, inactive: false };

describe('growth and output scheduling', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('isolates experimental portrait detections from the existing cache', () => {
    vi.stubEnv('PIPELINE_FAST_PORTRAIT_FRAMING', undefined);
    expect(framingCacheVersion()).toBe('v5');
    vi.stubEnv('PIPELINE_FAST_PORTRAIT_FRAMING', 'true');
    expect(framingCacheVersion()).not.toBe('v5');
  });
  it('prioritizes recovery over generic promotions', () => {
    expect(classify({ ...base, hd: true, checkout: true })).toBe('Checkout unfinished');
    expect(classify({ ...base, ready: false, failed: true, near: true })).toBe('First recording failed');
    expect(classify({ ...base, hd: true, near: true })).toBe('HD clips used up');
    expect(classify({ ...base, repeated: true })).toBe('Repeated channel');
    expect(classify({ ...base, played: false })).toBe('Unwatched results');
  });
  it('allows only the intended job pair under each feature flag', () => {
    vi.stubEnv('WORKER_SPLIT_CONCURRENCY', 'true');
    vi.stubEnv('PIPELINE_FAST_FIRST_RENDER', 'true');
    const running = { total: 1, ANALYZE: 1, RENDER: 0 };
    const free = { id: 'FREE', workerConcurrency: 1 };
    const paid = { ...free, id: 'STARTER' };
    expect(hasRoomFor('RENDER', running, free)).toBe(false);
    expect(hasRoomFor('RENDER', running, free, true)).toBe(true);
    expect(hasRoomFor('RENDER', running, paid)).toBe(true);
    expect(hasRoomFor('ANALYZE', running, paid)).toBe(false);
    expect(hasRoomFor('PUBLISH', running, paid)).toBe(false);
    expect(hasRoomFor('RENDER', { ...running, total: 2, RENDER: 1 }, paid)).toBe(false);
  });
  it('waits for sibling writes before cleaning up failed parallel output', async () => {
    const order: string[] = [];
    await expect(outputBatch(true, async () => { throw Error('HD failed'); },
      async () => { await new Promise(resolve => setTimeout(resolve, 10)); order.push('SD'); },
      async () => 'thumb', async key => { order.push('cleanup ' + key); })).rejects.toThrow('HD failed');
    expect(order).toEqual(['SD', 'cleanup thumb']);
  });
  it('retains sequential behavior and optional thumbnails', async () => {
    const order: string[] = [];
    const cleanup = vi.fn();
    expect(await outputBatch(false, async () => { order.push('HD'); }, async () => { order.push('SD'); },
      async () => null, cleanup)).toBeNull();
    expect(order).toEqual(['SD', 'HD']);
    expect(cleanup).not.toHaveBeenCalled();
  });
});
