import { freeAnalysisMessage, problemCode, recoveryAdvice } from '../services/recording-recovery.js';
import { describe, expect, it, vi } from 'vitest';
import { summarize, repeatChannel } from '../services/activation.js';
import { recordingProblem, lastHdOffer } from '../services/owner-growth.js';
import type { PrismaClient } from '@prisma/client';

describe('dashboard activation', () => {
  const day = 86400000;
  const event = (eventName: string, days: number, workspaceId = 'w', data = {}) => ({
    eventName, workspaceId, createdAt: new Date(days * day), metadataJson: JSON.stringify(data),
  });
  it('ignores malformed cohort records without losing valid owners', () => {
    const valid = event('assigned',1,'w',{phase:'a',arm:'pilot'});
    expect(summarize([{...valid,metadataJson:'{'}, event('assigned',1), valid], [], new Set(), new Date(2*day)))
      .toMatchObject([{group:'a / pilot',assigned:1}]);
  });
  it('counts owners once, prevents pre-assignment attribution and respects retention maturity', () => {
    const rows = [event('assigned',1,'w',{phase:'a',arm:'pilot'}),event('assigned',7,'x',{phase:'a',arm:'control'})];
    const result = summarize(rows, [event('CHECKOUT_STARTED',0), event('CLIP_DOWNLOADED',1,'w',{clipId:'a'}),
      event('CLIP_DOWNLOADED',2,'w',{clipId:'a'}),event('CLIP_DOWNLOADED',3,'w',{clipId:'b'}),
      event('RECOVERY_SHOWN',2),event('RECOVERY_SHOWN',3),event('REFUNDED',5),
      event('SUBSCRIPTION_ACTIVATED',4),event('CLIP_PREVIEW_PLAYED',9,'x')],new Set(),new Date(10*day));
    expect(result[0]).toMatchObject({ assigned:1, shown:1, downloaded:1, repeat:1, returned:1,
      checkout:0, activated:1, activePaid:0, refunded:1 });
    expect(result[1]).toMatchObject({ group:'a / control', mature:0, returned:0, played:1, downloaded:0 });
  });
  it('only suggests channel automation after separate recordings from the same channel', async () => {
    vi.stubEnv('GROWTH_CONTEXTUAL_OFFERS','true');
    vi.stubEnv('GROWTH_BEHAVIORAL_OFFERS','true');
    vi.stubEnv('GROWTH_PILOT_PERCENT','100');
    const clips = [{creatorId:'c',sourceVideoId:'a'},{creatorId:'c',sourceVideoId:'a'}];
    const db = { platformSetting:{findUnique:async()=>null},workspace:{findFirst:async()=>({})},
      conversionEvent:{findMany:async()=>['a','b'].map(clipId=>({metadataJson:JSON.stringify({clipId})}))},
      clipJob:{findMany:async()=>clips} } as unknown as PrismaClient;
    try {
      expect(await repeatChannel(db,'w','u')).toBe(false);
      clips[1]!.sourceVideoId='b';
      expect(await repeatChannel(db,'w','u')).toBe(true);
      vi.stubEnv('GROWTH_PILOT_PERCENT','0');
      expect(await repeatChannel(db,'w','u')).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });
  it('requires distinct downloads by this owner and respects recent dismissals', async () => {
    vi.stubEnv('GROWTH_CONTEXTUAL_OFFERS','true');
    vi.stubEnv('GROWTH_BEHAVIORAL_OFFERS','true');
    vi.stubEnv('GROWTH_PILOT_PERCENT','100');
    const downloads = ['a','a'].map(clipId => ({clipId,userId:'u'}));
    const blocked = vi.fn().mockResolvedValue(null);
    const claim = vi.fn().mockResolvedValue({ count: 1 });
    const db = { platformSetting: {findUnique:async()=>null},workspace:{findFirst:async()=>({})},
      conversionEvent:{findFirst:blocked,createMany:claim,findMany:async()=>downloads.map(d=>({metadataJson:JSON.stringify(d)}))},
      automationTrial:{findFirst:async()=>null},clipJob:{findFirst:async()=>({id:'a'})} } as unknown as PrismaClient;
    const check = () => lastHdOffer(db,'w','u','a',new Date(0),true);
    try {
      expect(await check()).toBe(false);
      downloads.push({clipId:'b',userId:'other'});
      expect(await check()).toBe(false);
      downloads.push({clipId:'b',userId:'u'});
      blocked.mockResolvedValueOnce({id:'recent'});
      expect(await check()).toBe(false);
      expect(await check()).toBe(true);
      expect(claim).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
  });
  it.each([
    ['Audio download produced no file','audio'], ['Invalid timed speech cue','transcript'],
    ['A shared scan window is missing','storage'], ['moov atom not found','media'], ['EAI_AGAIN','network'],
  ])('classifies nested %s errors without persisting diagnostic details', (detail, code) => {
    const error = new Error('sensitive URL', {cause:new Error(detail + ' private-token')});
    const message = freeAnalysisMessage(error, "We could not finish checking this recording. We'll try again automatically.");
    expect(message).not.toMatch(/private-token|sensitive URL/);
    expect(problemCode(message)).toBe(code);
    expect(message).toContain("We'll try again automatically.");
    expect(freeAnalysisMessage(error, 'The platform is limiting downloads right now.')).toBe('The platform is limiting downloads right now.');
  });
  it('avoids unnecessary uploads for interrupted work and preserves unknown diagnoses', () => {
    expect(recoveryAdvice(problemCode('Analysis stopped responding.')).href).toBe('/sources');
    expect(recoveryAdvice(problemCode('This video is private')).href).toBe('/sources?upload=1');
    expect(problemCode('We could not finish checking this recording.')).toBe('unknown');
  });
  it('never displays private diagnostic text', () => {
    expect(recordingProblem('private /secret')).toBe('We could not access this recording');
    expect(recordingProblem('internal /secret')).not.toContain('secret');
  });
});
