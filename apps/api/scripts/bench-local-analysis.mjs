// Run only in a disposable worker with isolated MinIO and a local fixture.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createPresignedS3Url, getS3StorageConfig } from '../dist/integrations/storage.js';
import { createRecordingAnalyzer } from '../dist/engines/editing/recording-analysis.js';
import { renderVerticalShortWithSfx } from '@clip-network/clip-engine';
import { WATERMARK_PNG } from '../dist/services/watermark.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
const config = getS3StorageConfig();
assert.equal(config?.endpoint, 'http://cn-growth-storage:9000');
assert.equal(config.bucket, 'fixture');
assert.equal(process.env.NODE_ENV, 'development');
const creator = process.argv.includes('--creator');
const seconds = creator ? Number(execFileSync('ffprobe', ['-v','error','-show_entries','format=duration',
  '-of','csv=p=0','/tmp/creator.mp4'], {encoding:'utf8'})) : Number(process.argv[2] ?? 3600);
assert(seconds >= (creator ? 12 : 60) && seconds <= 3600);
const url = (method, objectKey) => createPresignedS3Url({ config, method, objectKey, expiresSec: 3600 });
const bucket = await fetch(url('PUT',''), {method:'PUT'});
assert([200,409].includes(bucket.status), 'Bucket HTTP ' + bucket.status);
const key = 'source-' + seconds + '.mp4';
const file = creator ? '/tmp/creator.mp4' : '/tmp/' + key;
if (!creator) execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','color=c=navy:s=1280x720:r=10',
  '-stream_loop','-1','-i','/tmp/voice.wav','-t',String(seconds),'-c:v','libx264','-preset','ultrafast',
  '-c:a','aac','-b:a','64k','-movflags','+faststart',file]);
const upload = await fetch(url('PUT', key), {method:'PUT', body:readFileSync(file)});
assert(upload.ok,'Upload HTTP ' + upload.status);
const analyze = createRecordingAnalyzer({ modelPath: '/opt/clip-models/base.bin',
  scanModelPath: '/opt/clip-models/base-q8_0.bin', asr: null, llm: null });
const prefix = 'bench/' + Date.now();
console.log('Starting local analysis', seconds, prefix);
const start = performance.now();
const result = await analyze({platform:'UPLOAD',videoUrl:'fixture.mp4',mediaUrl:url('GET',key),
  title:creator ? 'Local creator fixture' : 'Synthetic race commentary', spokenLanguage:'en', requiredTopics:[], bannedKeywords:[],
  score:()=>50, maxRecordingSec:7200, candidatePool:3, skipCaptions:true, firstPass:process.argv.includes('--first-pass')},
  config, prefix);
const wallSec = (performance.now() - start) / 1000;
console.log(JSON.stringify({status:result.status, partial:!!result.partial, seconds, wallSec,
  realtime:result.partial ? null : seconds/wallSec, windows:result.cost?.windowMs?.length, steps:result.cost?.stepsMs,
  hostedSeconds:result.cost?.hostedAsrSec, transcriptSource:result.cost?.transcriptSource}));
assert.equal(result.status,'READY');
assert.equal(result.cost.hostedAsrSec,0);
const response = await fetch(url('GET', prefix + '/transcript.json'));
assert(response.ok);
const manifest = await response.json();
const best = manifest.highlights[0];
assert(best && best.endSec > best.startSec, 'No usable highlight in the stored transcript');
const output = mkdtempSync('/tmp/bench-output-');
try {
  writeFileSync(output + '/watermark.png', WATERMARK_PNG);
  const rendered = await renderVerticalShortWithSfx({sourceVideoPath:file, outputMp4Path:output + '/output.mp4',
    segments:[{startSec:best.startSec,endSec:best.endSec}], cues:best.cues,
    layout:'CENTER_CROP_9_16',captionStyle:'HIGH_ENERGY',enableSfx:false,pairedStandard:true});
  assert(rendered.captionCueCount > 0);
  for (const name of ['output.mp4','standard.mp4']) {
    const bytes = readFileSync(output + '/' + name);
    const object = prefix + '/' + name;
    assert((await fetch(url('PUT',object),{method:'PUT',body:bytes})).ok);
    const download = await fetch(url('GET',object));
    assert(download.ok && Buffer.from(await download.arrayBuffer()).equals(bytes));
  }
  console.log(JSON.stringify({firstPlayableSec:(performance.now()-start)/1000, highlights:manifest.highlights.length,
    captionCues:rendered.captionCueCount, durationSec:rendered.durationSec, verifiedFiles:2}));
} finally { rmSync(output,{recursive:true,force:true}); }
