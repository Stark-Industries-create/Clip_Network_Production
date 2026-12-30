// Isolated Docker benchmark only. Reads one completed --presets run and makes a local comparison sheet.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { BUILT_IN_EDITING_STYLES, PLAIN_STYLE_ID } from '@clip-network/shared';
import { createPrismaClient } from '../dist/db.js';
import { getS3StorageConfig, createPresignedS3Url } from '../dist/integrations/storage.js';

const config = getS3StorageConfig();
assert.equal(config.endpoint, 'http://cn-growth-storage:9000');
assert.equal(config.bucket, 'fixture');
assert.equal(new URL(process.env.DATABASE_URL).hostname, 'cn-growth-pg');
const prefix = process.argv[2];
assert.match(prefix, /^[0-9a-f-]{36}$/);
const db = createPrismaClient('api');
const styles = [...BUILT_IN_EDITING_STYLES.map(style => style.id), PLAIN_STYLE_ID];
const frames = [];
const get = objectKey => createPresignedS3Url({config, method: 'GET', objectKey});
try {
  const jobs = await db.clipJob.findMany({where:{id:{startsWith:prefix + '-clip-'}}});
  assert.equal(jobs.length, styles.length);
  for (const [index, style] of styles.entries()) {
    const job = jobs.find(item => item.id === prefix + '-clip-' + index);
    assert.equal(job?.executionStatus, 'COMPLETED', style);
    assert(job.outputMp4Path && job.thumbnailKey);
    const decode = (key, options) => execFileSync('ffmpeg', ['-v','error','-xerror','-threads','2',
      '-i',get(key),...options], {timeout:60000, maxBuffer:2**20});
    decode(job.outputMp4Path, ['-map','0:v:0','-map','0:a:0','-f','null','-']);
    decode(job.thumbnailKey, ['-map','0:v:0','-f','null','-']);
    const frame = decode(job.outputMp4Path, ['-ss','2','-frames:v','1','-vf','scale=162:288','-pix_fmt','rgb24','-f','rawvideo','-']);
    assert.equal(frame.length, 162*288*3, style);
    frames.push(frame);
    console.log(JSON.stringify({style, quality:job.qualityIssue, framesChecked:frames.length}));
  }
  execFileSync('ffmpeg',['-v','error','-f','rawvideo','-pix_fmt','rgb24','-s','162x288','-i','-',
    '-vf','tile=8x' + Math.ceil(styles.length/8),'-frames:v','1','-q:v','2','-y','/tmp/preset-check.jpg'],
    {input:Buffer.concat(frames),timeout:30000});
  assert.equal(jobs.filter(job => job.qualityIssue).length,0,'Inspect flagged presets before accepting this batch');
} finally {
  await db.$disconnect();
}
