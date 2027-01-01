// Only fixed messages leave the worker. Errors may contain signed URLs or private file paths.
const messages = {
  audio: 'We could not read the recording audio',
  transcript: 'We could not prepare the transcript',
  storage: 'We could not load or save the recording data',
  media: 'We could not read the video file',
  network: 'The connection to the recording source failed',
  interrupted: 'The recording check was interrupted',
  access: 'We could not access this recording',
  blocked: 'The platform blocked the download',
  timeout: 'The recording download timed out',
  language: 'Try a recording in a supported language',
  moments: 'We could not find a strong moment in this recording',
  unknown: 'We could not finish this recording',
} as const;
export type Problem = keyof typeof messages;

export function problemCode(text: string): Problem {
  for (const [key, label] of Object.entries(messages)) if (text.startsWith(label)) return key as Problem;
  if (/private|removed|members-only|access refused/i.test(text)) return 'access';
  if (/sign-in|limiting downloads/i.test(text)) return 'blocked';
  if (/timed out/i.test(text)) return 'timeout';
  if (/language/i.test(text)) return 'language';
  if (/no moment strong enough/i.test(text)) return 'moments';
  if (/stopped responding/i.test(text)) return 'interrupted';
  return 'unknown';
}

export function recordingProblem(error: string | null) {
  return messages[problemCode(error ?? '')];
}

// Refine only the generic fallback. Keep existing explicit platform, retry and access messages.
export function freeAnalysisMessage(error: unknown, fallback: string) {
  if (!fallback.startsWith('We could not finish checking this recording.')) return fallback;
  const parts: string[] = [];
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    parts.push(current.message, String((current as NodeJS.ErrnoException).code ?? ''));
    current = current.cause;
  }
  const detail = parts.join(' ');
  const code = /Could not store the recording transcript|Source transcript unavailable|Shared analysis output is missing|shared scan window is missing|ENOSPC/i.test(detail) ? 'storage'
    : /Audio download produced no file|no audio stream|does not contain any stream/i.test(detail) ? 'audio'
    : /Invalid source transcript|Invalid timed speech cue|Source transcript exceeds|transcription failed/i.test(detail) ? 'transcript'
    : /Invalid source video size|moov atom not found|Invalid data found when processing input/i.test(detail) ? 'media'
    : /ECONNREFUSED|EAI_AGAIN|ENETUNREACH|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(detail) ? 'network'
    : null;
  return code ? messages[code] + ". We'll try again automatically." : fallback;
}

export function recoveryAdvice(code: Problem) {
  if (code === 'storage' || code === 'network' || code === 'interrupted') return {
    label: 'Review sources', href: '/sources',
    message: 'Open the original recording and choose Find moments to retry. You do not need another upload.',
  };
  if (code === 'moments') return { label: 'Choose a recording', href: '/sources',
    message: 'Try a different recording with a clear highlight or a shorter conversation.' };
  return { label: 'Upload a recording', href: '/sources?upload=1',
    message: code === 'audio' || code === 'transcript'
      ? 'Choose a video with audible speech. Check the audio track before uploading.'
      : 'Upload a video you own or have permission to use. You can also review the original in Sources.' };
}
