import { afterEach, expect, it, vi } from 'vitest';
import { returnVisit } from './return-visit';

afterEach(() => vi.unstubAllGlobals());
it('keeps the gap through navigation, isolated per workspace, until Home acknowledges it', () => {
  for (const name of ['localStorage', 'sessionStorage']) {
    const values = new Map<string, string>();
    vi.stubGlobal(name, { getItem: (key: string) => values.get(key) ?? null, setItem: values.set.bind(values), removeItem: values.delete.bind(values) });
  }
  const start = Date.now();
  const after = start + 3 * 86400000;
  expect(returnVisit('owner', 'a', start).since).toBe(0);
  expect(returnVisit('owner', 'a', after).since).toBe(start);
  expect(returnVisit('owner', 'b', after).since).toBe(0);
  const home = returnVisit('owner', 'a', after + 1);
  expect(home.since).toBe(start);
  home.acknowledge();
  expect(returnVisit('owner', 'a', after + 2).since).toBe(0);
});
