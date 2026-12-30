import { NextRequest, type NextFetchEvent } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { middleware } from './middleware';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('counts only known categories without forwarding personal data or prefetches', () => {
  const fetcher = vi.fn(async (_url: URL, _options: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetcher);
  vi.stubEnv('GROWTH_COUNTER_SECRET', 'test-key');
  vi.stubEnv('GROWTH_COUNTER_API_ORIGIN', 'https://api.example.test');
  const visit = (path: string, extra = {}) => middleware(new NextRequest('https://test.invalid' + path, {
    headers: { accept: 'text/html', cookie: 'private=value', ...extra },
  }), { waitUntil: vi.fn() } as unknown as NextFetchEvent);
  visit('/pricing?from=checkout&private=value');
  visit('/pricing', { rsc: '1' });
  visit('/dashboard?from=private');
  visit('/guides/private');
  expect(fetcher.mock.calls.map(([, options]) => JSON.parse(String(options.body)))).toEqual([
    { kind: 'page', bucket: '/pricing' }, { kind: 'email', bucket: 'checkout' }, { kind: 'page', bucket: '/guides' },
  ]);
  expect(JSON.stringify(fetcher.mock.calls)).not.toContain('private');
  vi.stubEnv('GROWTH_COUNTER_API_ORIGIN', 'bad url');
  expect(visit('/pricing').status).toBe(200);
  expect(fetcher).toHaveBeenCalledTimes(3);
});
