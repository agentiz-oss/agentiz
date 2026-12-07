import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

/**
 * ffmpeg/ffprobe over a file on disk: duration, a mono speech-sized audio track cut into phrases at
 * its pauses, frames taken at the moments those phrases are said and at screen changes, and a
 * storyboard of them. The timing is the point: «вот здесь» means nothing without the frame that was
 * on the screen while it was being said. Everything runs in a private temp directory the caller
 * removes; arguments are always an array (never a shell string), so a file name cannot become a
 * command.
 */

const run = promisify(execFile);
const FFMPEG = process.env.AGENTIZ_FFMPEG_BIN || 'ffmpeg';
const FFPROBE = process.env.AGENTIZ_FFPROBE_BIN || 'ffprobe';
const TIMEOUT_MS = 5 * 60_000;
/** Below the per-task attachment limit, with room for a second video. */
export const MAX_FRAMES = 40;
/** How different two consecutive frames must be to count as another screen (ffmpeg `scene` score). */
const SCENE_SCORE = 0.08;
/** Frames closer than this show the same thing. */
const FRAME_GAP_S = 1.5;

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

export interface Frame {
  path: string;
  /** Seconds from the start of the video. */
  at: number;
}

export interface Segment {
  start: number;
  end: number;
}

export interface ExtractedMedia {
  duration: number | null;
  storyboard: string | null;
  frames: Frame[];
  audio: string | null;
  /** Where the speech is, cut at pauses; empty for silence or an unknown duration. */
  segments: Segment[];
  /** Loudest sample of the audio track in dB (0 = full scale); `null` when it could not be measured. */
  maxVolumeDb: number | null;
  workDir: string;
}

/** How many evenly spaced frames a clip gets at least: about one per 5 s, between 3 and 12. */
export function frameCount(duration: number | null): number {
  if (!duration) return 6;
  if (duration < 2) return 1;
  return Math.max(3, Math.min(12, Math.round(duration / 5)));
}

/** `75.4` → `01:15`. */
export function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Speech between pauses, merged into phrases of a useful length: a piece shorter than `min` joins
 * its neighbour (a model hears a lone word badly), one longer than `max` is cut (a frame reference
 * that spans a minute says nothing).
 */
export function phrases(silences: Segment[], duration: number, min = 5, max = 20): Segment[] {
  const speech: Segment[] = [];
  let cursor = 0;
  for (const silence of silences) {
    if (silence.start - cursor > 0.4) speech.push({ start: cursor, end: silence.start });
    cursor = Math.max(cursor, silence.end);
  }
  if (duration - cursor > 0.4) speech.push({ start: cursor, end: duration });

  const merged: Segment[] = [];
  for (const piece of speech) {
    const last = merged[merged.length - 1];
    if (last && (last.end - last.start < min || piece.end - piece.start < 1.5) && piece.end - last.start <= max) last.end = piece.end;
    else merged.push({ ...piece });
  }
  return merged.flatMap((piece) => {
    const parts = Math.ceil((piece.end - piece.start) / max);
    const step = (piece.end - piece.start) / parts;
    return Array.from({ length: parts }, (_, i) => ({ start: piece.start + i * step, end: piece.start + (i + 1) * step }));
  });
}

/**
 * Which moments to keep: the middle and the end of every phrase (a person points, then says «здесь»),
 * every screen change, and an even spread so a silent stretch is not blank. In that order of
 * priority when there are more than fit.
 */
export function frameTimes(duration: number, segments: Segment[], scenes: number[], limit = MAX_FRAMES): number[] {
  const last = Math.max(0, duration - 0.2);
  const even = Array.from({ length: frameCount(duration) }, (_, i) => ((i + 0.5) * duration) / frameCount(duration));
  const chosen: number[] = [];
  const add = (at: number) => {
    const time = Math.min(last, Math.max(0, at));
    if (chosen.length < limit && chosen.every((other) => Math.abs(other - time) >= FRAME_GAP_S)) chosen.push(time);
  };
  segments.forEach((segment) => add((segment.start + segment.end) / 2));
  // Half a second after the change: past the transition animation.
  scenes.forEach((at) => add(at + 0.5));
  segments.forEach((segment) => add(segment.end - 0.3));
  even.forEach(add);
  return chosen.sort((a, b) => a - b);
}

async function silences(audio: string, maxVolumeDb: number | null, duration: number): Promise<Segment[]> {
  const noise = Math.max(-45, Math.round((maxVolumeDb ?? -10) - 28));
  const { stderr } = await run(FFMPEG, ['-v', 'info', '-i', audio, '-af', `silencedetect=noise=${noise}dB:d=0.6`, '-f', 'null', '-'],
    { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  const found: Segment[] = [];
  let start: number | null = null;
  for (const match of String(stderr).matchAll(/silence_(start|end):\s*(-?[\d.]+)/g)) {
    if (match[1] === 'start') start = Math.max(0, Number(match[2]));
    else if (start !== null) { found.push({ start, end: Number(match[2]) }); start = null; }
  }
  if (start !== null) found.push({ start, end: duration });
  return found;
}

async function sceneChanges(file: string): Promise<number[]> {
  const { stderr } = await run(FFMPEG, ['-v', 'info', '-i', file, '-an', '-vf', `scale=360:-2,select='gt(scene,${SCENE_SCORE})',showinfo`, '-f', 'null', '-'],
    { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  return [...String(stderr).matchAll(/pts_time:\s*([\d.]+)/g)].map((match) => Number(match[1]));
}

/** One phrase of the audio track as its own file. */
export async function cutAudio(audio: string, segment: Segment, target: string): Promise<void> {
  // A quarter of a second of margin: a cut exactly at the pause eats the first consonant.
  const from = Math.max(0, segment.start - 0.25);
  await run(FFMPEG, ['-v', 'error', '-y', '-ss', from.toFixed(3), '-t', (segment.end + 0.25 - from).toFixed(3), '-i', audio, '-c:a', 'libmp3lame', '-b:a', '48k', target],
    { timeout: TIMEOUT_MS });
}

export async function extractMedia(file: string, kind: MediaKind, maxFrames = MAX_FRAMES): Promise<ExtractedMedia> {
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agentiz-media-'));
  const info = await probe(file);
  const result: ExtractedMedia = { duration: info.duration, storyboard: null, frames: [], audio: null, segments: [], maxVolumeDb: null, workDir };

  if (info.hasAudio) {
    // Mono 16 kHz 48 kbit/s: what speech models want, and 25 MB lasts over an hour.
    const audio = path.join(workDir, 'audio.mp3');
    await run(FFMPEG, ['-v', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audio], { timeout: TIMEOUT_MS });
    if (fs.existsSync(audio) && (await fs.promises.stat(audio)).size > 0) {
      result.audio = audio;
      result.maxVolumeDb = await maxVolume(audio);
      const silent = result.maxVolumeDb !== null && result.maxVolumeDb < SILENCE_DB;
      if (!silent && info.duration) {
        result.segments = phrases(await silences(audio, result.maxVolumeDb, info.duration).catch((): never[] => []), info.duration);
      }
    }
  }

  if (kind === 'video' && info.hasVideo) {
    const numbered = (index: number) => path.join(workDir, `frame-${String(index).padStart(2, '0')}.jpg`);
    if (info.duration) {
      const scenes = await sceneChanges(file).catch((): never[] => []);
      for (const at of frameTimes(info.duration, result.segments, scenes, maxFrames)) {
        const target = numbered(result.frames.length + 1);
        await run(FFMPEG, ['-v', 'error', '-y', '-ss', at.toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale='min(1280,iw)':-2`, '-q:v', '3', target],
          { timeout: TIMEOUT_MS });
        if (fs.existsSync(target)) result.frames.push({ path: target, at });
      }
    } else {
      // Unknown duration: one per second, as many as a storyboard holds.
      await run(FFMPEG, ['-v', 'error', '-y', '-i', file, '-vf', `fps=1,scale='min(1280,iw)':-2`, '-frames:v', String(Math.min(12, maxFrames)), '-q:v', '3', path.join(workDir, 'frame-%02d.jpg')],
        { timeout: TIMEOUT_MS });
      for (let index = 1; fs.existsSync(numbered(index)); index += 1) result.frames.push({ path: numbered(index), at: index - 1 });
    }

    if (result.frames.length > 1) {
      const cols = Math.min(5, result.frames.length);
      const rows = Math.ceil(result.frames.length / cols);
      const sheet = path.join(workDir, 'storyboard.jpg');
      await run(FFMPEG, [
        '-v', 'error', '-y', '-start_number', '1', '-i', path.join(workDir, 'frame-%02d.jpg'),
        '-vf', `scale=360:-2,tile=${cols}x${rows}:padding=4:margin=4`,
        '-frames:v', '1', '-q:v', '3', sheet,
      ], { timeout: TIMEOUT_MS });
      if (fs.existsSync(sheet)) result.storyboard = sheet;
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
