import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CaptionStyleIdSchema, LayoutModeSchema, DURATION_PRESETS, OUTPUT_FORMATS, TEXT_BOX_PRESETS,
  clipLengthsFor, frameSizeOf } from '@clip-network/shared';
import { buildTemplateAss, buildSfxMixFilterGraph, renderVerticalShortWithSfx, SFX_PRESETS } from '@clip-network/clip-engine';

describe('duration picker', () => {
  for (const durationPreset of DURATION_PRESETS) {
    it(durationPreset, () => {
      const lengths = clipLengthsFor({ durationPreset, customMinSec: 12, customMaxSec: 24 });
      expect(lengths.minSec).toBeLessThanOrEqual(lengths.targetSec);
      expect(lengths.maxSec).toBeGreaterThanOrEqual(lengths.targetSec);
      if (durationPreset === 'CUSTOM') expect(lengths).toMatchObject({ minSec: 12, targetSec: 18, maxSec: 24 });
      else if (durationPreset === 'AUTO') expect(lengths).toEqual(clipLengthsFor(null));
      else expect(Math.abs(lengths.targetSec - Number(durationPreset))).toBeLessThanOrEqual(1);
    });
  }
});

let installed = true;
try { for (const tool of ['ffmpeg', 'ffprobe']) execFileSync(tool, ['-version'], { stdio: 'ignore' }); }
catch { installed = false; }

describe.skipIf(!installed)('manual preset renders', () => {
  let directory: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'cn-presets-'));
    execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=1280x720:rate=12:duration=2',
      '-f','lavfi','-i','anullsrc=r=48000:cl=stereo:d=2','-c:v','libx264','-preset','ultrafast','-c:a','aac','source.mp4'], { cwd: directory });
  });
  afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

  for (const { id } of Object.values(SFX_PRESETS)) {
    it(`mixes audible ${id} over silence`, () => {
      const graph = buildSfxMixFilterGraph({ baseAudioLabel: '0:a', cues: [{ preset: id, atSec: 0.2 }] });
      const pcm = execFileSync('ffmpeg', ['-v','error','-i','source.mp4','-filter_complex',graph.filterParts.join(';'),
        '-map','[' + graph.outputLabel + ']','-f','s16le','-'], { cwd: directory });
      expect(pcm.length).toBeGreaterThan(1.9 * 48000 * 4);
      expect(pcm.some(byte => byte !== 0)).toBe(true);
    });
  }

  for (const [i, layout] of LayoutModeSchema.options.entries()) {
    for (const [j, captionStyle] of CaptionStyleIdSchema.options.entries()) {
      const cases = process.env['FULL_PRESET_MATRIX'] === 'true'
        ? OUTPUT_FORMATS.flatMap(format => TEXT_BOX_PRESETS.map(preset => ({ format, preset })))
        : [{ format: OUTPUT_FORMATS[(i + j) % OUTPUT_FORMATS.length]!, preset: TEXT_BOX_PRESETS[(i + j) % TEXT_BOX_PRESETS.length]! }];
      it.each(cases)(`${layout} / ${captionStyle} / $format / $preset`, async ({ format, preset }) => {
        const frame = frameSizeOf(format);
        const overlay = buildTemplateAss(undefined, { title: '', creatorName: '', durationSec: 2,
          texts: [{ text: 'Test title', preset, x: frame.width / 2, y: 200, startSec: 0, endSec: 1.8 }] }, frame);
        expect(overlay).toContain('Test title');
        writeFileSync(join(directory, 'overlay.ass'), overlay!);
        const outputMp4Path = join(directory, 'result.mp4');
        await renderVerticalShortWithSfx({
          sourceVideoPath: join(directory, 'source.mp4'), outputMp4Path, layout, captionStyle, frame,
          segments: [{startSec: 0, endSec: 2}], cues: [{ startSec: 0.1, endSec: 1.9, text: 'A clear test caption' }],
          enableSfx: false, overlayAssFile: 'overlay.ass', speakerFaces: [0.3,0.7],
          facecamCrop: { x: 0, y: 0, width: 320, height: 180 },
        });
        const {streams} = JSON.parse(execFileSync('ffprobe', ['-v','error','-show_streams','-of','json',outputMp4Path], { encoding: 'utf8' }));
        expect(streams).toEqual(expect.arrayContaining([expect.objectContaining({ codec_type: 'video', ...frame }),
          expect.objectContaining({ codec_type: 'audio' })]));
        execFileSync('ffmpeg', ['-v','error','-xerror','-i',outputMp4Path,'-f','null','-']);
      }, 60000);
    }
  }
});
