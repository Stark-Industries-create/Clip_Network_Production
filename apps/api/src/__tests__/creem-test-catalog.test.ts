import { afterEach, expect, it, vi } from 'vitest';
import { validateSettings } from '../platform-settings.js';
import { SAAS_PLANS } from '@clip-network/shared';
import { creemProductInterval, getCreemProductIdForPlan, resolvePlanTierFromCreemProduct, setCreemFetch, verifyCreemTestCatalog } from '../integrations/creem.js';

afterEach(() => {
  setCreemFetch(null);
  vi.unstubAllEnvs();
});

it('refuses live and missing keys before any request', async () => {
  const fetcher = vi.fn();
  setCreemFetch(fetcher);
  for (const key of ['', 'creem_live_fixture12345']) {
    vi.stubEnv('CREEM_API_KEY', key);
    await expect(verifyCreemTestCatalog()).rejects.toThrow('test key');
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it('checks test products read-only and forgets discovered products on a key change', async () => {
  vi.stubEnv('CREEM_API_KEY', 'creem_test_catalog12345');
  vi.stubEnv('CREEM_PRODUCT_STARTER', '');
  vi.stubEnv('CREEM_PRODUCT_STARTER_YEARLY', 'prod_annual');
  setCreemFetch(async (url, init) => {
    expect(new URL(String(url)).origin).toBe('https://test-api.creem.io');
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('error');
    return Response.json({ items: [
      { id: 'prod_month', price: SAAS_PLANS.STARTER.priceMonthlyUsd * 100, currency: 'USD', billing_type: 'recurring', billing_period: 'every-month' },
      { id: 'prod_annual', price: 1, currency: 'USD', billing_type: 'recurring', billing_period: 'every-year' },
    ] });
  });
  const results = await verifyCreemTestCatalog();
  expect(results[0]?.status).toBe('verified');
  expect(results[1]?.status).toBe('mismatch');
  expect(await getCreemProductIdForPlan('STARTER')).toBe('prod_month');
  expect(creemProductInterval('prod_month')).toBe('month');
  vi.stubEnv('CREEM_API_KEY', 'creem_test_another12345');
  expect(resolvePlanTierFromCreemProduct('prod_month')).toBeNull();
  expect(creemProductInterval('prod_month')).toBeNull();
});

it('checks an admin product change against unchanged monthly products', () => {
  vi.stubEnv('CREEM_PRODUCT_STARTER', 'prod_existing');
  expect(validateSettings({ CREEM_PRODUCT_PRO_YEARLY: 'prod_existing' })).toContain('separate product ID');
  expect(validateSettings({ CREEM_PRODUCT_PRO_YEARLY: 'prod_annual_new' })).toBeNull();
});
