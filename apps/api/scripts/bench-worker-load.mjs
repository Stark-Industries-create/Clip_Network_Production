// Requires docker-compose.worker-load.yml. All jobs and media live in disposable local containers.
import { BUILT_IN_EDITING_STYLES, MATCH_STYLE_ID, PLAIN_STYLE_ID, matchedStyle, EditingStyleSpecSchema } from '@clip-network/shared';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createPrismaClient } from '../dist/db.js';
import { standardKeyOf } from '../dist/services/hd-clips.js';
import { AUTO_TRIM_LOG, RENDER_LEASE_MS } from '../dist/engines/editing/render-clip.js';
import { getS3StorageConfig, createPresignedS3Url } from '../dist/integrations/storage.js';
const config = getS3StorageConfig();
assert.equal(config.endpoint,'http://cn-growth-storage:9000');
assert.equal(config.bucket,'fixture');
assert.equal(new URL(process.env.DATABASE_URL).hostname,'cn-growth-pg');
assert.equal(process.env.WORKER_QUEUES,'render');
assert(!process.env.RESEND_API_KEY);
const db = createPrismaClient('api');
const presets = process.argv[2] === '--presets';
const styles = [...BUILT_IN_EDITING_STYLES, {id: PLAIN_STYLE_ID, spec: null}];
const n = presets ? styles.length : Number(process.argv[2] ?? 36);
assert(Number.isInteger(n) && n >= 2 && (presets || n <= 60));
const prefix = randomUUID();
const expectCrash = process.argv.includes('--expect-crash');
const leases = new Map();
const recovered = new Map();
const url = (method,objectKey) => createPresignedS3Url({config,method,objectKey});
try {
  const bucket = await fetch(url('PUT',''),{method:'PUT'});
  assert([200,409].includes(bucket.status));
  if (presets) {
    assert(process.env.BENCH_REFERENCE_TEXT?.trim(), 'Provide the reference transcript of the first 16 seconds.');
    for (const family of ['Anton', 'Caveat', 'Permanent Marker', 'Instrument Serif']) {
      const resolved = execFileSync('fc-match', ['-f', '%{family}', family], {encoding:'utf8'}).trim();
      assert(resolved.split(',').includes(family), 'Missing caption font: ' + family);
    }
  }
  const source = readFileSync('/tmp/creator.mp4');
  const probe = path => JSON.parse(execFileSync('ffprobe', ['-v','error','-show_entries',
    'stream=codec_type,start_time,duration,width,height','-of','json',path],{encoding:'utf8',timeout:20000})).streams;
  const streams = probe('/tmp/creator.mp4');
  const audio = streams.find(s=>s.codec_type==='audio');
  assert(Number(streams.find(s=>s.codec_type==='video')?.duration)>=20 &&
    Number(audio?.start_time)+Number(audio?.duration)>=20,'Fixture must cover the first 20 seconds');
  const spread = process.argv.includes('--spread');
  assert(!(spread && process.argv.includes('--check-delayed-fixture')));
  const end = Math.min(Number(streams.find(s => s.codec_type === 'video').duration),
    Number(audio.start_time) + Number(audio.duration));
  const starts = Array.from({length:n}, (_, i) => spread ? Math.floor((end - 17) * i / (n - 1)) : presets ? 0 : i % 5);
  const ids = Array.from({length:Math.min(6,n)},(_,i)=>prefix+'-'+i);
  for (const id of ids) {
    await db.workspace.create({data:{id,name:id,slug:id,planTier:presets ? 'PRO' : 'FREE'}});
    await db.creatorAccount.create({data:{id,workspaceId:id,handle:id,displayName:'Fixture',
      channelUrl:'https://fixture.test/'+id,platform:'YOUTUBE',autoMonitorEnabled:false}});
    assert((await fetch(url('PUT',id+'/source.mp4'),{method:'PUT',body:source})).ok);
  }
  const started = Date.now();
  await db.clipJob.createMany({data:Array.from({length:n},(_,i)=>{
    const workspaceId=ids[i % ids.length];
    const startSec=starts[i];
    const style = presets ? styles[i] : null;
    return {id:prefix+'-clip-'+i,
      ...(style ? {editingStyleId: style.id, styleJson: style.spec && style.id !== MATCH_STYLE_ID ? JSON.stringify(style.spec) : null} : {}), workspaceId, creatorId:workspaceId, sourceUrl:'https://fixture.test/video',
      automationSourceKey:workspaceId+'/source.mp4',title:'Bench '+i,startSec,endSec:startSec+16,durationSec:16,
      transcript:process.env.BENCH_REFERENCE_TEXT ?? '',layout:'CENTER_CROP_9_16',captionStyle:'HIGH_ENERGY',
      assScript:'',compliancePassed:true,complianceScore:100,complianceReportJson:'{}',executionStatus:'QUEUED'};
  })});
  let peak=0, reported=-1;
  const where = {workspaceId:{in:ids}};
  for (;;) {
    const jobs=await db.clipJob.findMany({where,select:{id:true,executionStatus:true,renderAttempts:true,renderLeaseAt:true,errorMessage:true}});
    if (expectCrash) {
      for (const job of jobs) {
        if (job.executionStatus !== 'RUNNING' || !job.renderLeaseAt) continue;
        if (job.renderAttempts === 1) leases.set(job.id, +job.renderLeaseAt);
        if (job.renderAttempts === 2 && !recovered.has(job.id)) {
          const lastLease = leases.get(job.id);
          assert(lastLease, 'Did not observe original lease');
          const ageMs = +job.renderLeaseAt - lastLease;
          assert(ageMs >= RENDER_LEASE_MS, 'Job reclaimed before original lease expired');
          recovered.set(job.id, ageMs);
          console.log(JSON.stringify({reclaimed:job.id, ageMs, elapsed:(Date.now()-started)/1000}));
        }
      }
    }
    const completed=jobs.filter(j=>j.executionStatus==='COMPLETED').length;
    const active=jobs.filter(j=>j.executionStatus==='RUNNING').length;
    peak=Math.max(peak,active);
    if (reported!==completed) console.log(JSON.stringify({prefix,completed,active,elapsed:(Date.now()-started)/1000}));
    reported=completed;
    const bad=jobs.find(j=>!['COMPLETED','RUNNING','QUEUED'].includes(j.executionStatus)||j.renderAttempts>2||j.errorMessage);
    if(bad) throw Error(JSON.stringify(bad));
    if(completed===n) break;
    if(Date.now()-started>(presets ? n*90000 : 1200000)) throw Error('Queue stalled');
    await sleep(1000);
  }
  const elapsed=(Date.now()-started)/1000;
  const jobs=await db.clipJob.findMany({where,orderBy:{durationMs:'asc'}});
  const keys=new Set();
  let earlyTrims=0;
  for (const j of jobs) {
    const logs=JSON.parse(j.executionLogsJson);
    assert.equal(j.renderAttempts,1 + Number(logs.includes(AUTO_TRIM_LOG)) + Number(recovered.has(j.id)));
    if(logs.some(line=>line.includes('before the audio track started'))) earlyTrims++;
    if (spread) {
      const start = starts[Number(j.id.split('-').at(-1))];
      const trimmed = logs.includes(AUTO_TRIM_LOG);
      const early = logs.some(line => line.includes('before the audio track started'));
      assert(j.startSec >= start && j.endSec <= start + 16 && j.durationSec >= 5);
      assert(Math.abs(j.endSec - j.startSec - j.durationSec) < 0.01);
      if (!trimmed) assert.equal(j.endSec, start + 16);
      if (!trimmed && !early) assert.equal(j.startSec, start);
      if (trimmed) assert(j.durationSec < 16);
    }
    if(process.argv.includes('--check-delayed-fixture')) {
      const original=Number(j.id.split('-').at(-1))%5;
      assert(Math.abs(j.startSec - (original < 2 ? 2.52 : original))<0.011);
      assert.equal(j.endSec,original+16);
    }
    if (presets) {
      const requested = styles[Number(j.id.split('-').at(-1))];
      const expected = requested.id === MATCH_STYLE_ID ? matchedStyle(null, j.contentType) : requested;
      const cues = j.assScript.match(/^Dialogue:/gm)?.length ?? 0;
      console.log(JSON.stringify({preset:requested.id, resolved:j.editingStyleId, cues, quality:j.qualityIssue,
        duration:j.durationSec, attempts:j.renderAttempts, ms:j.durationMs}));
      assert.equal(j.editingStyleId, expected.id);
      assert.deepEqual(j.styleJson ? JSON.parse(j.styleJson) : null, expected.spec ? EditingStyleSpecSchema.parse(expected.spec) : null);
      assert(cues > 0, 'No captions: ' + requested.id);
    }
    for (const key of [j.outputMp4Path,...(presets ? [] : [standardKeyOf(j.outputMp4Path)]),j.thumbnailKey]) {
      assert(key && !keys.has(key),'Missing or duplicate output');
      keys.add(key);
      const head=await fetch(url('HEAD',key),{method:'HEAD'});
      assert(head.ok && Number(head.headers.get('content-length'))>0,key);
      if(key!==j.thumbnailKey) {
        const streams=probe(url('GET',key));
        const video=streams.find(s=>s.codec_type==='video');
        const audio=streams.find(s=>s.codec_type==='audio');
        assert.equal(video?.width,key===j.outputMp4Path?1080:540);
        assert.equal(video.height,video.width*16/9);
        assert(Math.abs(Number(video.duration)-j.durationSec)<0.25);
        assert(Math.abs(Number(audio?.duration)-Number(video.duration))<0.25);
      }
    }
  }
  if (presets) assert.deepEqual(jobs.filter(job => job.qualityIssue).map(job => job.editingStyleId), [], 'Preset quality flags');
  assert.equal(await db.publishPost.count({where}),0);
  assert.equal(await db.lifecycleEmail.count(),0);
  assert(peak>=2);
  if (expectCrash) assert.equal(recovered.size,1,'Expected exactly one lost render to be recovered');
  if (process.argv.includes('--release-fixtures')) {
    // Keep workers warm between batches without exhausting the disposable MinIO tmpfs.
    for (const key of [...keys, ...ids.map(id => id + '/source.mp4')]) {
      assert(key.includes(prefix));
      const result = await fetch(url('DELETE', key), {method:'DELETE', redirect:'error'});
      assert(result.ok, 'Could not release verified benchmark fixture');
    }
  }
  console.log(JSON.stringify({prefix,n,peak,elapsed,...(spread ? {starts} : {}),files:keys.size,earlyTrims,attempts:jobs.reduce((sum,j)=>sum+j.renderAttempts,0),p50:jobs[Math.ceil(n*.5)-1].durationMs,
    p95:jobs[Math.ceil(n*.95)-1].durationMs,perHour:Math.round(n*3600/elapsed),
    ...(expectCrash ? {reclaimedAfterMs:[...recovered.values()][0]} : {})}));
} finally {await db.$disconnect()}
