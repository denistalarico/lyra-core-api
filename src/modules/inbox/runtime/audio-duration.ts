import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpeg from 'ffmpeg-static';

/**
 * The demuxer is forced from the declared type: the bytes come from a lead, and
 * letting ffmpeg probe them would let a playlist disguised as audio open other
 * files or addresses.
 */
const DEMUXERS: Record<string, string> = {
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'audio/mp4': 'mov',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/webm': 'matroska',
  'audio/x-wav': 'wav',
};

/**
 * Transcription is billed per minute and `gpt-4o*` / `gpt-transcribe` answers do
 * not carry the duration, so it is decoded locally. `undefined` when it cannot
 * be measured: the budget then keeps the reserved amount.
 */
export async function measureAudioSeconds(
  bytes: Buffer,
  mimeType: string,
): Promise<number | undefined> {
  const demuxer = DEMUXERS[mimeType.split(';')[0].trim().toLowerCase()];
  if (!ffmpeg || !demuxer) return undefined;
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), 'lyra-audio-duration-'));
    const source = join(directory, 'audio');
    await writeFile(source, bytes);
    const { stdout } = await promisify(execFile)(
      ffmpeg,
      [
        ...['-nostdin', '-v', 'error', '-nostats', '-progress', 'pipe:1'],
        ...['-protocol_whitelist', 'file', '-f', demuxer, '-i', source],
        ...['-vn', '-f', 'null', '-'],
      ],
      { timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    const last = [...stdout.matchAll(/^out_time_us=(\d+)$/gm)].at(-1)?.[1];
    const seconds = Number(last) / 1_000_000;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  } catch {
    return undefined;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
