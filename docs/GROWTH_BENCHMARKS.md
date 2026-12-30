# Local Docker and video benchmarks

[Machine-readable results](growth-benchmark-results.json) include per-stage timings, file sizes, encoder fallback counts and the number of verified files. All times are in seconds except `wallMs`, export percentiles and the entries in `steps`, which use milliseconds.

These measurements use generated material. No real accounts, live email, production storage or payment credentials are required. Linux containers run on Docker Desktop. All test Compose services use internal networks, cached local images and no public ports.

## Reproduce

Compile the current tree from the repository root. The two Compose files expect the API, worker and MinIO images from the local application stack, plus postgres:16.16-alpine. Pulling is disabled. If dependencies have changed, rebuild the local images first. The tests mount current JavaScript and schemas over the image dependencies.

```powershell
node node_modules/typescript/bin/tsc -p packages/shared
node node_modules/typescript/bin/tsc -p packages/clip-engine
node node_modules/typescript/bin/tsc -p apps/api
docker compose -p cn-local-growth -f docker-compose.growth-test.yml up --abort-on-container-exit --exit-code-from api
docker compose -p cn-local-growth -f docker-compose.growth-test.yml down
```

Check the exit code from each run before cleanup. Use fresh, dedicated project names. The test creates and verifies an owner over HTTP, checks anonymous and owner access, seeds a completed clip, starts and stops the trial, checks both quota and duplicate-start behavior, previews campaigns, and tests invalid and valid local billing signatures. It verifies paid suppression and checks that preview created no claims. The role change uses a fresh login. The simulated billing event does not call a gateway. All 78 migrations passed on PostgreSQL 16.16. In a separate local browser check the campaign preview showed disabled templates and analytics had no horizontal page overflow at 375 or 1440 pixels.

## HD and standard exports

Run `node apps/api/scripts/bench-exports.mjs 12 2` with FFmpeg and ffprobe on PATH. The arguments control jobs per configuration and concurrent slots. An optional third argument selects encoders, for example `libx264` on CPU-only machines. Check fallback counts before interpreting hardware results.

The fixture loops a 60-second 1080p30 test pattern and tone into a one-hour 1.84 GB MP4. Each 30-second vertical output joins two 15-second cuts separated by five seconds with captions. Start positions span 0–3,560 seconds. Each configuration rendered twelve HD and twelve watermarked standard files. All 96 outputs passed resolution and audio/video duration checks. The machine had a Ryzen 7 5700X and a GeForce RTX 3050 6 GB. Encoder metadata showed zero fallbacks.

| Encoder | Output mode | Batch seconds | Median job | p95 job | Combined MB |
|---|---|---:|---:|---:|---:|
| CPU x264 | Separate | 96.65 | 16.37 s | 17.22 s | 189.7 |
| CPU x264 | Paired | 82.79 | 13.12 s | 14.88 s | 191.5 |
| NVIDIA NVENC | Separate | 70.82 | 11.52 s | 12.44 s | 397.7 |
| NVIDIA NVENC | Paired | 60.60 | 9.62 s | 11.34 s | 398.0 |

Paired output reduced batch time by 14.3% on CPU and 14.4% on GPU. GPU files used roughly twice the storage. Check visual quality and realistic egress cost before changing defaults. Batch time includes verification. Per-job timing excludes the extra output probes. With twelve samples, p95 is the slowest observation. These are single local runs, with some concurrent development activity.

The first exploratory run was stopped when chronological cuts decoded from the beginning. All four measured runs include the corrected seek path. A separate FFmpeg test verifies that the correct bright frame and audible tone are followed by black and silence after a late cut. The table does not estimate the speedup attributable to seeking.

## Creator footage and sustained render queue

The local creator fixture was a 24-second VP9 recording at 2560 × 1440 and 60 fps with AAC audio beginning 2.666 seconds into the file. The original stays local. The analysis run used local Whisper, took 5.78 seconds, and produced one 16.47-second highlight with 13 caption cues. Both outputs passed the storage round trip at 14.10 seconds including analysis. There were no hosted transcription charges.

The independent queue test feeds the same footage to six synthetic workspaces. Each job asks for a 16-second cut starting at 0, 1, 2, 3 or 4 seconds. These deliberately overlapping cuts exercise framing, captions, delayed audio, encoding, playback checks and object storage. They use a placeholder reference transcript, so QA can correctly route clips to review. This measures processing capacity, not caption accuracy or editorial selection.

Use an existing local source file. The optional delayed-fixture assertions are specific to this recording. Remove that argument for other inputs and use footage with at least 20 seconds of video and audio coverage. Only the source file is mounted, read-only. PostgreSQL and MinIO data live in temporary memory-backed storage. No ports are exposed. Workers only take render tasks.

```powershell
$env:BENCH_CREATOR_FILE = (Resolve-Path apps/api/data/speed-inference-source.mp4).Path
$env:BENCH_THREADS = '4'
$env:BENCH_PAIRED = 'true'
$env:BENCH_PARALLEL = 'true'
docker compose -p cn-local-load -f docker-compose.worker-load.yml up -d --scale worker=3 --wait
docker compose -p cn-local-load -f docker-compose.worker-load.yml exec -T controller node scripts/bench-local-analysis.mjs --creator
docker compose -p cn-local-load -f docker-compose.worker-load.yml exec -T controller node scripts/bench-worker-load.mjs 15 --check-delayed-fixture
docker compose -p cn-local-load -f docker-compose.worker-load.yml logs --no-color worker
docker compose -p cn-local-load -f docker-compose.worker-load.yml down
```

Each worker has one slot, a four-CPU quota and a 2,400 MB memory limit. The readiness check waits for a file written after a successful database heartbeat. The controller times the batch until all jobs are complete, polling once per second. It checks output files after the timer stops. For the two-worker setup use two replicas, ten jobs, both flags false and an empty thread setting. Run each test in a fresh project. For long runs check the storage limit first.

The two-worker baseline took 269.07 seconds for ten jobs, including four extra renders to remove the initial silence. After checking stream timestamps before rendering, those same cuts started at 2.52 seconds on the first attempt. The quality pass also verifies decoding of both streams. If a QA filter fails, a separate strict playback check remains mandatory. The revised run took 181.59 seconds for ten jobs, a 32.5% reduction. The earlier run overlapped some local test activity, so treat the elapsed difference as indicative. The eliminated rerenders were confirmed directly in PostgreSQL.

The three-worker test also enables paired encoding, parallel writes and an explicit FFmpeg thread limit. The thread setting applies per codec and filter pool, not as a cap on the entire process. Compare the complete configurations. Changing several variables together cannot establish their individual contributions.

| Run | Jobs | Attempts | Batch time | First completion observed | Final-attempt p95 | Clips/hour equivalent |
|---|---:|---:|---:|---:|---:|---:|
| Two workers, baseline | 10 | 14 | 269.07 s | 80.37 s | 46.71 s | 134 |
| Two workers, revised | 10 | 10 | 181.59 s | 34.14 s | 41.01 s | 198 |
| Three workers, paired | 15 | 15 | 205.17 s | 39.37 s | 50.33 s | 263 |

All three replicas completed five jobs each. The revised batches produced 25 distinct HD files, 25 standard files and 25 thumbnails. Every video passed dimension and duration checks, including audio coverage. Both revised runs preserved the expected start and end timestamps. The database contained zero lifecycle emails and zero scheduled posts. Paired rendering reported no fallback. In the two-worker runs, the mean combined playback and QA time dropped from 2.66 to 1.53 seconds per final attempt.

For latency-sensitive work, the revised two-worker run had the quickest first observed completion and lowest p95. The three-worker configuration had the highest batch throughput. Its p95 was 9.32 seconds higher. On this small sample the reported p95 is the slowest job. These rates cover a continuously queued batch lasting a few minutes, with no claim of multi-hour stability or linear scaling to other hosts.

[Queue timings and completed jobs by worker](creator-load-results.json) include wall seconds, final-attempt p50 and p95 milliseconds, and mean stage milliseconds. The upload total overlaps its substeps. Throughput is extrapolated from each finite batch. All runs used one creator source and a single Docker host.

### Sustained batch

Repeating the paired configuration with 36 jobs took 520.469 seconds (249 clips/hour equivalent). Each worker completed 12 jobs. All 36 succeeded on their first attempt, including 15 early trims. Median render time was 42.01 seconds and p95 was 53.42 seconds. Successive groups of 12 completions took 174.924, 173.785 and 171.760 seconds. There was no sustained slowdown in this batch.

Docker stats sampled roughly every ten seconds showed a maximum of 1.80 GiB per worker against a 2.34 GiB limit. Sampling can miss brief peaks. There were zero worker restarts or OOM kills. Storage held six inputs and all 108 verified outputs. Both email and publication tables stayed empty. This 8.7-minute run cannot establish multi-hour stability.

### Two-hour run on the same workers

The [14 batches](creator-soak-results.json) used the paired configuration above. Keep the controller and the same three workers running. Repeat the 36-job command with both `--check-delayed-fixture` and `--release-fixtures` for two hours, finishing the last batch. The second flag removes only verified outputs and inputs belonging to the current generated benchmark prefix. Keep the stack disposable because its database still records the completed jobs.

PostgreSQL measured 7,205.421 seconds between the first enqueue and the last completion, including gaps for verification and cleanup between batches. Each worker finished 168 jobs. All 504 completed on their first attempt, averaging 251.8 clips/hour. The median was 40.337 seconds and p95 was 53.975 seconds across individual renders. The controller checked 1,008 videos and 504 thumbnails. All workers remained healthy with zero restarts, and the final bucket held zero fixture objects. Both email and publication tables stayed empty.

The second batch overlapped regression suites and reached 193 clips/hour. Batches 4 through 10 reached 262–273 clips/hour. The last batch reached 249. These samples include host contention. The source was repeated with five cut offsets and six temporary workspaces per batch. This does not measure distinct creator demand or cross-host capacity.

### Other input formats

[Six-job format tests](creator-format-results.json) used three paired workers per fresh project. Omit `--check-delayed-fixture` for other sources because it encodes the original recording's timestamps.

| Local file | Mode | Batch seconds | Mean framing seconds | Verified outputs |
|---|---|---:|---:|---:|
| ishowspeed-split-screen-hd.mp4 | Default | 131.759 | 38.081 | 18 |
| ishowspeed-split-screen-hd.mp4 | Fast portrait | 91.461 | 14.408 | 18 |
| data/nasa-render-qa/source.mp4 | Default | 87.430 | 9.359 | 18 |

The portrait input is a derivative of the creator recording. The NASA source is a separate 640×360 recording. Each batch took six attempts. The optional portrait mode reduced batch time by 30.6% but changed shot selection. On source seconds 3–19 both versions detected two faces. The default framed the left speaker at clip seconds 7–9. The fast mode stayed on the right. Intermediate heights of 1536, 1706 and 1920 also changed the shot sequence.

Keep `PIPELINE_FAST_PORTRAIT_FRAMING=false`. The default detector produced byte-identical JSON to the original on that cut. Use `BENCH_FAST_PORTRAIT=true` only for the experimental Docker comparison. The modes use separate cache keys. Review speaker switching across more creators before considering a default change.

### Cuts across additional recordings

The [spread results](creator-spread-results.json) cover two local AV1 recordings and two H.264 portrait exports. These are four files, not four verified distinct creators. Run the paired configuration with `bench-worker-load.mjs 6 --spread` for each landscape recording and three jobs for each portrait export. The controller distributes 16-second cuts across the common audio and video duration. Use a fresh project per source. Keep fast portrait framing disabled.

| Source | Jobs | Attempts | Seconds | Outputs |
|---|---:|---:|---:|---:|
| raj-source.mp4 | 6 | 6 | 151.625 | 18 |
| episode.mp4 | 6 | 6 | 89.446 | 18 |
| clip-262s-v2.mp4 | 3 | 4 | 156.045 | 9 |
| We-have-an-amazing-suite-of-instruments.mp4 | 3 | 3 | 101.661 | 9 |
| clip-262s-v2.mp4 repeat | 3 | 4 | 135.737 | 9 |

All 21 jobs finished. The same clip needed an automatic quality trim twice, once per run. The repeat validated the revised cut-bound checks. Mean transcription was 44.14 seconds on the shorter AV1 recording. Mean framing ranged from 41.39 to 51.22 seconds across the portrait batches. Regression suites shared this host during parts of the run. These checks verify media structure, duration and audio coverage. They do not score caption accuracy or framing choices.

### Editing presets

[Per-preset results](preset-render-results.json) follow catalog order, then Plain. Three workers rendered the first 16 seconds of the local AV1 studio episode on disposable Pro workspaces. All 55 built-ins and Plain completed on the first attempt in 961.352 seconds. Match resolved to Studio Talk. All 56 outputs had caption events and passed the worker quality checks. A separate pass decoded every HD video with audio and every thumbnail. No publication or email records were created.

A [second pass on the NASA source](preset-nasa-results.json) completed 56 first-attempt renders on three workers. All had caption cues, zero quality flags and decodable video, audio and thumbnails. Concurrent builds shared the machine, so use this pass for correctness only.

Use the worker-load Compose setup above with the studio recording. Set `BENCH_REFERENCE_TEXT` to a local transcript of its first 16 seconds. The reference used here came from an earlier transcription of this cut, so the comparison checks consistency, not independent recognition accuracy. Before teardown run these commands, substituting the prefix printed by the benchmark.

```powershell
docker compose -p cn-local-load -f docker-compose.worker-load.yml exec -T -e BENCH_REFERENCE_TEXT controller node scripts/bench-worker-load.mjs --presets
docker compose -p cn-local-load -f docker-compose.worker-load.yml exec -T controller node scripts/verify-preset-media.mjs <prefix>
docker compose -p cn-local-load -f docker-compose.worker-load.yml cp controller:/tmp/preset-check.jpg ./preset-check.jpg
```

The comparison sheet samples second two, left to right in rows of eight. The source includes baked-in text that can be cropped or overlap generated captions. Review clean masters separately. The test stack mounts the repository's fonts and footage over the cached image. Recheck fonts in any newly built image.

The API test file `preset-matrix.test.ts` exercises all 16 manual layout and caption pairings, rotating across the four frame sizes and three text-box presets. It also checks the eight duration settings and synthesizes each of eight effects over silence. Set `FULL_PRESET_MATRIX=true` to exercise every combination of layout, caption, frame size and text box. All 192 combinations passed locally with FFmpeg, along with the 16 duration and sound checks.

### Graceful shutdown

In a separate five-job run, worker 3 received SIGTERM with one active task. It finished that task before exiting. Workers 1 and 2 completed two jobs each. The controller verified all 15 files, five attempts, zero publishing records and zero lifecycle email records. The drain took 97.46 seconds from enqueue to completion while regression tests were running. This check covers a controlled shutdown. Abrupt host failure and lease recovery were outside this test.

### Worker crash during transcription

In a fresh three-worker project, replace the 15-job command above with
`docker compose -p cn-local-load -f docker-compose.worker-load.yml exec -T controller node scripts/bench-worker-load.mjs 9 --check-delayed-fixture --expect-crash`.
In a second terminal, confirm the disposable replica is transcribing with `docker top cn-local-load-worker-3` and wait for the controller to observe its first lease. Run `docker kill --signal KILL cn-local-load-worker-3` once. Leave both surviving workers running until verification finishes. Use the same teardown as above.

Worker 3 exited with code 137. Seven jobs finished in 122.44 seconds. At lease expiry the same Free workspace's queued job took the available slot. The interrupted job was reclaimed 204.287 seconds after its last observed lease, 24.287 seconds beyond the 180-second minimum. The controller observed all nine completions after 229.671 seconds. Workers 1 and 2 completed five and four jobs respectively. PostgreSQL recorded ten attempts, zero lifecycle emails and zero publish posts. MinIO held exactly six inputs and 27 verified outputs. This covers a process crash before upload on a healthy host. It leaves failures during upload and host loss untested.

## Worker analysis

Set `BENCH_SPEECH_WAV` to the absolute path of a synthetic speaking voice WAV. The worker repeats it over a solid 720p background. Default length is 3,600 seconds. The benchmark runs the uploaded-media analyzer, local Whisper, speaker labeling and rules-based selection on an eight-CPU Docker limit. It reads the selected highlight from the stored transcript, encodes both versions, and verifies that MinIO returns identical bytes. Fixture creation and input upload are outside the timer.

```powershell
# Optional Windows fixture for an isolated run. Keep this shell open through cleanup.
Add-Type -AssemblyName System.Speech
$generatedVoiceFixture = Join-Path ([IO.Path]::GetTempPath()) ("growth-" + [guid]::NewGuid() + ".wav")
$env:BENCH_SPEECH_WAV = $generatedVoiceFixture
$voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  $voice.SetOutputToWaveFile($env:BENCH_SPEECH_WAV)
  $voice.Speak('When I watched the first recording I noticed something strange. The fastest player had stopped moving just before the end of the race. Let me explain how this happened. The road was slippery, and the car had lost a wheel. The rest of the team decided to push. In the final seconds they crossed the finish line together. That was the most surprising moment of the season. The crowd was cheering so loudly I could barely hear the commentator. Next week we are going to meet the team and take a closer look at their training.')
} finally { $voice.Dispose() }
$env:BENCH_SECONDS = '3600'
$env:BENCH_PASS = '--first-pass'
docker compose -p cn-local-media -f docker-compose.media-test.yml up --abort-on-container-exit --exit-code-from bench
docker compose -p cn-local-media -f docker-compose.media-test.yml down
# Remove only the generated fixture if you created it above.
if ($generatedVoiceFixture) { Remove-Item -LiteralPath $generatedVoiceFixture }
```

Use `BENCH_PASS=--full` for the full recording. The initial full-analysis measurement covered 30 windows in 257.07 seconds (14.0× real time). Transcription took 218.71 seconds, speaker labeling 35.57 seconds. The stored transcript included 1,986 cues and 11 highlights, with zero hosted audio seconds. This measurement ended before rendering.

The separate first-pass run analyzed six windows in 58.14 seconds and returned two highlights. It selected a 71.37-second clip with 25 caption cues. Total time from analysis start through rendering and byte verification of both files was 82.03 seconds. The full scan covered five times as many windows. First-pass timing describes how soon a preview can be ready. It excludes the later work to complete the scan.

The tests exercise local processing and storage. They do not measure creator-platform downloads, hosted inference, public network delays, multi-machine queue saturation, or real-user conversion.
