import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

/**
 * ffmpeg/ffprobe over a file on disk: duration, a storyboard (one tiled sheet), individual frames
 * and a mono speech-sized audio track. Everything runs in a private temp directory the caller
 * removes; arguments are always an array (never a shell string), so a file name cannot become a
 * command.
 */

const run = promisify(execFile);
const FFMPEG = process.env.AGENTIZ_FFMPEG_BIN || 'ffmpeg';
const FFPROBE = process.env.AGENTIZ_FFPROBE_BIN || 'ffprobe';
const TIMEOUT_MS = 5 * 60_000;
export const MAX_FRAMES = 12;

const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi|3gp|gif)$/i;
const AUDIO_EXT = /\.(ogg|oga|opus|mp3|m4a|wav|aac|flac)$/i;

export type MediaKind = 'video' | 'audio';

export function mediaKindOf(fileName: string, mimeType: string | null): MediaKind | null {
  const mime = (mimeType ?? '').toLowerCase();
  if (mime.startsWith('video/') || VIDEO_EXT.test(fileName)) return 'video';
  if (mime.startsWith('audio/') || AUDIO_EXT.test(fileName)) return 'audio';
  return null;
}

export async function ffmpegAvailable(): Promise<boolean> {
  try {
    await run(FFMPEG, ['-version'], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function probe(file: string): Promise<{ duration: number | null; hasAudio: boolean; hasVideo: boolean }> {
  const { stdout } = await run(FFPROBE, [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file,
  ], { timeout: 60_000 });
  const parsed = JSON.parse(stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string }> };
  const duration = Number(parsed.format?.duration);
  const types = new Set((parsed.streams ?? []).map((stream) => stream.codec_type));
  return { duration: Number.isFinite(duration) && duration > 0 ? duration : null, hasAudio: types.has('audio'), hasVideo: types.has('video') };
}

export interface ExtractedMedia {
  duration: number | null;
  storyboard: string | null;
  frames: string[];
  audio: string | null;
  /** Loudest sample of the audio track in dB (0 = full scale); `null` when it could not be measured. */
  maxVolumeDb: number | null;
  workDir: string;
}

/** How many frames for a clip: about one per 2–3 s, between 3 and {@link MAX_FRAMES}. */
export function frameCount(duration: number | null): number {
  if (!duration) return 6;
  if (duration < 2) return 1;
  return Math.max(3, Math.min(MAX_FRAMES, Math.round(duration / 2.5)));
}

export async function extractMedia(file: string, kind: MediaKind): Promise<ExtractedMedia> {
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agentiz-media-'));
  const info = await probe(file);
  const result: ExtractedMedia = { duration: info.duration, storyboard: null, frames: [], audio: null, maxVolumeDb: null, workDir };

  if (kind === 'video' && info.hasVideo) {
    const count = frameCount(info.duration);
    // Evenly over the clip; for an unknown duration, one per second.
    const rate = info.duration ? `${count}/${info.duration.toFixed(3)}` : '1';
    await run(FFMPEG, [
      '-v', 'error', '-y', '-i', file,
      '-vf', `fps=${rate},scale='min(1280,iw)':-2`,
      '-frames:v', String(count), '-q:v', '3',
      path.join(workDir, 'frame-%02d.jpg'),
    ], { timeout: TIMEOUT_MS });
    result.frames = (await fs.promises.readdir(workDir))
      .filter((name) => /^frame-\d+\.jpg$/.test(name)).sort().map((name) => path.join(workDir, name));

    if (result.frames.length > 1) {
      const cols = Math.min(4, result.frames.length);
      const rows = Math.ceil(result.frames.length / cols);
      const sheet = path.join(workDir, 'storyboard.jpg');
      await run(FFMPEG, [
        '-v', 'error', '-y', '-i', file,
        '-vf', `fps=${rate},scale=360:-2,tile=${cols}x${rows}:padding=4:margin=4`,
        '-frames:v', '1', '-q:v', '3', sheet,
      ], { timeout: TIMEOUT_MS });
      if (fs.existsSync(sheet)) result.storyboard = sheet;
    }
  }

  if (info.hasAudio) {
    // Mono 16 kHz 48 kbit/s: what speech models want, and 25 MB lasts over an hour.
    const audio = path.join(workDir, 'audio.mp3');
    await run(FFMPEG, ['-v', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audio], { timeout: TIMEOUT_MS });
    if (fs.existsSync(audio) && (await fs.promises.stat(audio)).size > 0) {
      result.audio = audio;
      result.maxVolumeDb = await maxVolume(audio);
    }
  }
  return result;
}

/**
 * Below this the track is silence, not speech. A screen recording made without a microphone still
 * carries an audio stream, digitally silent (-91 dB); real speech peaks around -20…-3 dB.
 */
export const SILENCE_DB = -50;

async function maxVolume(audio: string): Promise<number | null> {
  try {
    const { stderr } = await run(FFMPEG, ['-v', 'info', '-i', audio, '-af', 'volumedetect', '-f', 'null', '-'], { timeout: 120_000 });
    const match = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(String(stderr));
    if (!match) return null;
    return match[1] === '-inf' ? -Infinity : Number(match[1]);
  } catch {
    return null;
  }
}

export async function cleanup(media: ExtractedMedia): Promise<void> {
  await fs.promises.rm(media.workDir, { recursive: true, force: true }).catch(() => {});
}
