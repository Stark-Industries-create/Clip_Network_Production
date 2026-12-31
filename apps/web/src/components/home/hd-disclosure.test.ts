import { describe, expect, it } from 'vitest';
import { displayedPlans, FALLBACK_PLANS } from './fallback-plans';

describe('HD disclosure', () => {
  it('never mutates shared plans or changes existing accounts', () => {
    const before = JSON.stringify(FALLBACK_PLANS);
    for (const planTier of ['STARTER', 'PRO', 'ENTERPRISE', 'FREE']) {
      expect(displayedPlans(FALLBACK_PLANS, {planTier, hdClips:{limit:3}}, true)).toBe(FALLBACK_PLANS);
    }
    expect(displayedPlans(FALLBACK_PLANS, null, false)).toBe(FALLBACK_PLANS);
    for (const workspace of [null, {planTier:'FREE',hdClips:{limit:1}}]) {
      const adjusted = displayedPlans(FALLBACK_PLANS, workspace, true);
      expect(adjusted.find(p=>p.id==='FREE')?.hdClips).toBe(1);
      expect(adjusted.find(p=>p.id==='FREE')?.features).toContain('1 clip a month in full HD, no watermark');
      expect(adjusted.find(p=>p.id==='STARTER')).toBe(FALLBACK_PLANS.find(p=>p.id==='STARTER'));
    }
    expect(JSON.stringify(FALLBACK_PLANS)).toBe(before);
  });
});
