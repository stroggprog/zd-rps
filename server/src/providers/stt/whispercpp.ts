import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { Connection, ProviderInfo } from '../../types.js';
import { multipartPost, readJson, request } from '../http.js';
import { asString, asBoolean, resolveBinary } from '../../util.js';
import type { SttProvider } from '../types.js';

const info: ProviderInfo = {
  id: 'whispercpp',
  kind: 'stt',
  label: 'whisper.cpp (local server)',
  capabilities: {
    supportsModelList: false,
    supportsVoiceList: false,
    supportsVoiceCloning: false,
    supportsStreaming: false,
    options: [
      {
        key: 'openaiCompat',
        label: 'Use OpenAI-compatible endpoint (/v1/audio/transcriptions)',
        type: 'boolean',
        help: 'For whisper.cpp servers built with OpenAI compatibility. Off = native /inference endpoint.',
      },
    ],
    notes: [
      'Base URL is e.g. http://localhost:8080. Connection is tested against the /health endpoint; the model is chosen at server start.',
      'Browsers record webm/ogg; those recordings are converted to 16-bit WAV locally (sox) before upload.',
    ],
  },
};

export const whispercpp: SttProvider = {
  info,

  async test(conn: Connection): Promise<void> {
    const base = conn.baseUrl.replace(/\/+$/, '');
    await request(`${base}/health`, { method: 'GET' });
  },

  async transcribe(conn: Connection, audio: Buffer, mime: string): Promise<string> {
    const base = conn.baseUrl.replace(/\/+$/, '');
    const useOpenAi = asBoolean((conn.providerOptions as Record<string, unknown>).openaiCompat);

    // whisper.cpp accepts 16-bit WAV, FLAC and MP3 only. Anything else the
    // browser produces (webm/ogg/m4a/aac) is converted locally first.
    const lower = mime.toLowerCase();
    let payload = audio;
    let name = mimeExt(mime);
    if (!lower.includes('wav') && !lower.includes('flac') && !lower.includes('mp3')) {
      payload = await toWav16(audio, name);
      name = 'wav';
    }

    const form = new FormData();
    const blob = new Blob([payload], { type: name === 'wav' ? 'audio/wav' : mime });
    form.append('file', blob, `recording.${name}`);
    if (!useOpenAi) {
      form.append('response_format', 'json');
      form.append('temperature', asString((conn.providerOptions as Record<string, unknown>).temperature || '0.2'));
      const data = await readJson<{ text?: string }>(
        await multipartPost(`${base}/inference`, form),
      );
      return data.text ?? '';
    }
    form.append('model', conn.modelOrVoice || 'whisper-1');
    const data = await readJson<{ text?: string }>(
      await multipartPost(`${base}/v1/audio/transcriptions`, form),
    );
    return data.text ?? '';
  },
};

/** Converts any input format to 16-bit WAV via sox, falling back to ffmpeg (which
 * reads opus/webm without extra sox plugins). Temp files are cleaned up. */
async function toWav16(audio: Buffer, ext: string): Promise<Buffer> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const inPath = path.join(os.tmpdir(), `zdstt-${stamp}.${ext}`);
  const outPath = path.join(os.tmpdir(), `zdstt-${stamp}.wav`);
  try {
    await fs.writeFile(inPath, audio);
    const run = (bin: string, args: string[]): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        execFile(bin, args, { timeout: 120_000 }, (err, _o, errText) => {
          if (err) reject(new Error((errText ?? '').trim() || err.message));
          else resolve();
        });
      });
    try {
      await run(resolveBinary('sox'), [inPath, '-r', '16000', '-b', '16', outPath]);
    } catch (soxErr) {
      // sox needs libsox-fmt-opus for opus/webm — try ffmpeg instead.
      try {
        await run(
          resolveBinary('ffmpeg'),
          ['-y', '-i', inPath, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outPath],
        );
      } catch (ffErr) {
        throw new Error(
          `STT audio conversion failed (sox then ffmpeg): ${soxErr instanceof Error ? soxErr.message : ''} | ${ffErr instanceof Error ? ffErr.message : ''}`,
        );
      }
    }
    return await fs.readFile(outPath);
  } finally {
    await fs.rm(inPath, { force: true });
    await fs.rm(outPath, { force: true });
  }
}

function mimeExt(mime: string): string {
  if (mime.toLowerCase().includes('ogg')) return 'ogg';
  if (mime.toLowerCase().includes('mp3')) return 'mp3';
  if (mime.toLowerCase().includes('m4a')) return 'm4a';
  if (mime.toLowerCase().includes('aac')) return 'aac';
  return 'webm';
}
