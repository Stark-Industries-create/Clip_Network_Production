import { afterEach, describe, expect, it, vi } from 'vitest';
import { inPilot, recovery, contextualLimit, ownerAction, canPilotTrial } from '../services/owner-growth.js';
import { createCreemCheckout, setCreemFetch } from '../integrations/creem.js';

describe('owner growth isolation', () => {
  afterEach(() => { vi.unstubAllEnvs(); setCreemFetch(null); });
  it('fails closed and assigns stable owner cohorts', () => {
    for (const n of ['0', 'bad', '101', '-1']) {
      vi.stubEnv('GROWTH_PILOT_PERCENT', n);
      expect(inPilot('owner')).toBe(false);
    }
    vi.stubEnv('GROWTH_PILOT_PERCENT', '100');
    expect(inPilot('owner')).toBe(true);
    vi.stubEnv('GROWTH_PILOT_PERCENT', '25');
    expect(inPilot('owner')).toBe(inPilot('owner'));
  });
  it('never suggests retrying a hold or a permanent failure', () => {
    expect(recovery('SKIPPED','CLIP_QUOTA',1).label).toBe('Review recording');
    expect(recovery('SKIPPED',null,1).label).toBe('Review sources');
    expect(recovery('MOMENTS_READY',null,0).label).toBe('Pick a moment');
  });
  function fixture() {
    vi.stubEnv('GROWTH_PILOT_PERCENT','100');
    const now = new Date('2027-03-10T12:00:00Z');
    vi.stubEnv('GROWTH_BEHAVIORAL_OFFERS','true');
    const db = {
      platformSetting: { findUnique: vi.fn().mockResolvedValue(null) },
      workspace: { findFirst: vi.fn().mockResolvedValue({id:'w'}), findUnique: vi.fn().mockResolvedValue({
        planTier:'FREE', createdAt:now, clips:[{}], monthlyClipLimit:10, clipsUsedThisPeriod:10, periodResetAt:now,
      }) },
      conversionEvent: { findUnique:vi.fn().mockResolvedValue(null), findFirst:vi.fn().mockResolvedValue(null),
        upsert:vi.fn().mockResolvedValue({ createdAt:now }),findMany:vi.fn().mockResolvedValue([]) },
      lifecycleEmail: { findMany:vi.fn().mockResolvedValue([]) },
      automationTrial: { count: vi.fn().mockResolvedValue(0) },
      clipJob: { findFirst:vi.fn().mockResolvedValue(null), findMany:vi.fn().mockResolvedValue([{id:'clip',sourceVideoId:'source',completedAt:now}]) },
    };
    return {db,client: db as unknown as import('@prisma/client').PrismaClient,now};
  }
  it('suppresses paused offers and fails closed on a settings outage', async () => {
    const {db, client, now} = fixture();
    vi.stubEnv('GROWTH_FREE_RECOVERY','true');
    vi.stubEnv('GROWTH_CONTEXTUAL_OFFERS','true');
    db.platformSetting.findUnique.mockResolvedValueOnce({ key:'pilot.pause.FREE_RECOVERY' })
      .mockRejectedValueOnce(new Error('offline'));
    expect(await ownerAction(client,'w','u',now)).toBeNull();
    expect(await contextualLimit(client,'w','u',now)).toBeNull();
    expect(db.workspace.findFirst).not.toHaveBeenCalled();
    expect((await ownerAction(client,'w','u',now))?.kind).toBe('recover');
  });
  it('starts the timer once and renders an exact UTC reset date', async () => {
    const {db, client, now} = fixture();
    vi.stubEnv('GROWTH_CONTEXTUAL_OFFERS','true');
    expect(await contextualLimit(client,'w','u',now)).toBeNull();
    const later = new Date(+now + 3600000);
    expect((await contextualLimit(client,'w','u',later))?.message).toContain('2027-04-01 UTC');
    expect(db.conversionEvent.upsert.mock.calls[1]?.[0].update).toEqual({});
    db.lifecycleEmail.findMany.mockResolvedValue([{sentAt:now}]);
    expect(await contextualLimit(client,'w','u',later)).toBeNull();
  });
  it('uses recording-scoped history and ignores unrelated previous downloads', async () => {
    const {db,client,now} = fixture();
    vi.stubEnv('GROWTH_FREE_RECOVERY','true');
    db.conversionEvent.findMany.mockResolvedValue([{metadataJson:'{"clipId":"old"}'}]);
    expect(await ownerAction(client,'w','u',now)).toMatchObject({href:'/clips/clip'});
    db.conversionEvent.findMany.mockResolvedValue([{metadataJson:'{"sourceVideoId":"source"}'}]);
    expect(await ownerAction(client,'w','u',now)).toBeNull();
  });
  it('ranks recent clips by highlight score and offers another moment from that recording', async () => {
    const { db, client, now } = fixture();
    vi.stubEnv('GROWTH_FREE_RECOVERY','true');
    const clips = [20, 94, 80].map(totalScore => ({ id: String(totalScore), title: 'Clip', sourceVideoId: 's',
      completedAt: now, highlight: { totalScore } }));
    db.clipJob.findMany.mockResolvedValue(clips);
    expect(await ownerAction(client, 'w','u',now)).toMatchObject({ clip: { id: '94' }, next: '80' });
    db.conversionEvent.findMany.mockResolvedValue([{ eventName: 'CLIP_DOWNLOADED', metadataJson: '{"sourceVideoId":"s","clipId":"94"}' }]);
    expect(await ownerAction(client, 'w','u',now)).toMatchObject({ clip: { id: '80' } });
    db.conversionEvent.findFirst.mockResolvedValue({id: 'dismissed'});
    expect(await ownerAction(client, 'w','u',now)).toBeNull();
  });
  it('restricts recovery to the stable five percent cohort with contextual offers off', async () => {
    const { client,now } = fixture();
    vi.stubEnv('GROWTH_PILOT_PERCENT','5');
    vi.stubEnv('GROWTH_FREE_RECOVERY','true');
    vi.stubEnv('GROWTH_CONTEXTUAL_OFFERS','false');
    const owners = Array.from({ length:10000 },(_,i) => 'fixture-' + i);
    const sample = owners.filter(inPilot);
    expect(sample.length).toBeGreaterThan(400);
    expect(sample.length).toBeLessThan(600);
    expect(sample).toEqual(owners.filter(inPilot));
    expect((await ownerAction(client,'w',sample[0]!,now))?.kind).toBe('recover');
    expect(await ownerAction(client,'w',owners.find(id=>!inPilot(id))!,now)).toBeNull();
    expect(await contextualLimit(client,'w',sample[0]!,now)).toBeNull();
  });
  it('requires recent engagement and caps the pilot at twenty slots', async () => {
    const {db,client} = fixture();
    expect(await canPilotTrial(client,'w','u')).toBe(false);
    db.conversionEvent.findFirst.mockResolvedValue({id:'download'});
    expect(await canPilotTrial(client,'w','u')).toBe(true);
    db.clipJob.findFirst.mockResolvedValueOnce({ id:'waiting-paid' });
    expect(await canPilotTrial(client,'w','u')).toBe(false);
    db.automationTrial.count.mockResolvedValue(20);
    expect(await canPilotTrial(client,'w','u')).toBe(false);
  });
  const input = { workspaceId:'w', workspaceName:'test', customerEmail:'a@example.test',
    existingCustomerId:'cust_123456', planTier:'STARTER' as const, publicAppUrl:'http://localhost:3100', testDiscount:'FIXTURE' };
  it.each([['production','creem_test_mock12345678'],['test','creem_live_mock12345678']])('blocks discounts in %s with %s', async (env,key) => {
    vi.stubEnv('NODE_ENV',env);
    vi.stubEnv('CREEM_API_KEY',key);
    const fake = vi.fn();
    setCreemFetch(fake);
    expect(await createCreemCheckout(input)).toBeNull();
    expect(fake).not.toHaveBeenCalled();
  });
  it.each(['month','year'] as const)('only attaches the test code to the designated %s product', async interval => {
    vi.stubEnv('CREEM_API_KEY','creem_test_mock12345678');
    vi.stubEnv('CREEM_PRODUCT_STARTER','prod_month');
    vi.stubEnv('CREEM_PRODUCT_STARTER_YEARLY','prod_year');
    const calls: unknown[] = [];
    setCreemFetch(async (url, init) => {
      expect(String(url)).toBe('https://test-api.creem.io/v1/checkouts');
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({ id:'ch_test', checkout_url:'https://creem.io/test/checkout/ch_test' });
    });
    await createCreemCheckout({ ...input, interval });
    expect(calls).toMatchObject([{ product_id:'prod_' + interval, discount_code:'FIXTURE', units:1 }]);
  });
});
