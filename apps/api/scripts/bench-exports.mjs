// Build shared, clip-engine and API first. No database or external media required.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { renderVerticalShortWithSfx } from '@clip-network/clip-engine';
import { standardFileArgs } from '../dist/services/hd-clips.js';
import { WATERMARK_PNG } from '../dist/services/watermark.js';

const run = promisify(execFile);
const n = Number(process.argv[2] ?? 12);
const slots = Number(process.argv[3] ?? 2);
assert(Number.isInteger(n) && n >= 1 && n <= 500 && Number.isInteger(slots) && slots >= 1 && slots <= 8);
const dir = await mkdtemp(join(tmpdir(), 'cn-export-'));
const source = join(dir, 'hour.mp4');
const ff = (cwd, args) => run('ffmpeg', ['-y', '-v', 'error', ...args], { cwd, timeout: 300000 });
async function probe(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_type,width,height,duration:stream_tags=encoder', '-of', 'json', file]);
  const { streams } = JSON.parse(stdout);
  const v = streams.find(s => s.codec_type === 'video');
  const a = streams.find(s => s.codec_type === 'audio');
  assert(Math.abs(Number(a.duration) - Number(v.duration)) < 0.15, 'A/V duration mismatch');
  return v;
}
try {
  await ff(dir, ['-f','lavfi','-i','testsrc2=size=1920x1080:rate=30:duration=60',
    '-f','lavfi','-i','sine=frequency=340:sample_rate=48000:duration=60',
    '-c:v','libx264','-preset','veryfast','-g','60','-b:v','4M','-c:a','aac','minute.mp4']);
  await ff(dir, ['-stream_loop','59','-i','minute.mp4','-t','3600','-c','copy','hour.mp4']);
  const input = await probe(source);
  assert(Math.abs(+input.duration - 3600) < 0.15);
  console.log(JSON.stringify({ input, bytes: (await stat(source)).size, n, slots }));
  for (const encoder of (process.argv[4] ?? 'libx264,h264_nvenc').split(',')) {
    assert(['libx264','h264_nvenc','h264_qsv'].includes(encoder));
    process.env.CLIP_VIDEO_ENCODER = encoder;
    for (const pairedStandard of [false, true]) {
      const times = [];
      let next = 0, bytes = 0, fallbacks = 0;
      const started = performance.now();
      const workers = Array.from({length: slots}, async (_, slot) => {
        const cwd = join(dir, String(slot));
        await mkdir(cwd, { recursive: true });
        await writeFile(join(cwd, 'watermark.png'), WATERMARK_PNG);
        while (next < n) {
          const i = next++;
          const start = Math.floor(i * 3560 / Math.max(1, n - 1));
          const outputMp4Path = join(cwd, 'output.mp4');
          const begin = performance.now();
          await renderVerticalShortWithSfx({ sourceVideoPath: source, outputMp4Path, pairedStandard,
            segments: [{ startSec: start, endSec: start + 15 }, { startSec: start + 20, endSec: start + 35 }],
            cues: Array.from({length:10}, (_, j) => ({ startSec: 3*j, endSec: 3*j + 2.8, text: 'The next recording is ready for review' })),
            layout: 'CENTER_CROP_9_16', captionStyle: 'HIGH_ENERGY', enableSfx: false });
          if (!pairedStandard) await ff(cwd, standardFileArgs('output.mp4','watermark.png','standard.mp4'));
          times.push(Math.round(performance.now() - begin));
          for (const [file, width] of [['output.mp4',1080],['standard.mp4',540]]) {
            const path = join(cwd,file);
            const v = await probe(path);
            assert.equal(v.width,width);
            assert.equal(v.height,width*16/9);
            assert(Math.abs(+v.duration - 30) < 0.15);
            if (width === 1080 && !v.tags?.encoder?.includes(encoder)) fallbacks++;
            bytes += (await stat(path)).size;
          }
        }
      });
      const failed = (await Promise.allSettled(workers)).find(r => r.status === 'rejected');
      if (failed) throw failed.reason;
      const wallMs = Math.round(performance.now() - started);
      times.sort((a,b) => a-b);
      console.log(JSON.stringify({encoder, pairedStandard, fallbacks, n, slots, wallMs,
        p50: times[Math.ceil(n/2)-1], p95: times[Math.ceil(n*0.95)-1], clipsPerHour: Math.round(n*3600000/wallMs), bytes}));
    }
  }
} finally { await rm(dir, { recursive: true, force: true }); }
