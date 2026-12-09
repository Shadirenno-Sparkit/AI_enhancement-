import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { createLogger, errorMessage } from '../util/logger.js';

const log = createLogger('asr');

export interface AsrSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface AsrResult {
  text: string;
  segments: AsrSegment[];
  language: string;
  durationSec: number;
  /** 0–1 estimate used for the low-confidence flag (BR-U5). */
  confidence: number;
  provider: string;
}

export interface AsrProvider {
  readonly name: string;
  readonly live: boolean;
  transcribe(audioPath: string): Promise<AsrResult | null>;
}

/** Per-minute prices used for budget accounting only. Spec §6.2 Step 3. */
const PRICE_PER_MINUTE: Record<string, number> = {
  openai: 0.006,
  none: 0,
  'whisper-local': 0,
  assemblyai: 0.0062,
  deepgram: 0.0043,
  stub: 0,
};

export function asrCostUsd(providerName: string, seconds: number): number {
  const rate = PRICE_PER_MINUTE[providerName] ?? 0.006;
  return (seconds / 60) * rate;
}

/** Nothing to transcribe — used when no key is configured. */
class StubAsrProvider implements AsrProvider {
  readonly name = 'stub';
  readonly live = false;
  async transcribe(): Promise<AsrResult | null> {
    return null;
  }
}

/** OpenAI-compatible /audio/transcriptions (Whisper large-v3 class). */
class OpenAiAsrProvider implements AsrProvider {
  readonly name = 'openai';
  readonly live = true;
  constructor(private apiKey: string) {}

  async transcribe(audioPath: string): Promise<AsrResult | null> {
    const buffer = await fs.readFile(audioPath);
    const form = new FormData();
    form.append('file', new Blob([buffer]), path.basename(audioPath));
    form.append('model', 'whisper-1');
    form.append('response_format', 'verbose_json');

    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
    });
    if (!response.ok) {
      log.error('transcription request failed', { status: response.status });
      return null;
    }
    const body = (await response.json()) as {
      text: string;
      language?: string;
      duration?: number;
      segments?: { start: number; end: number; text: string; no_speech_prob?: number }[];
    };

    const segments: AsrSegment[] = (body.segments ?? []).map((s) => ({
      startSec: s.start,
      endSec: s.end,
      text: s.text.trim(),
    }));
    const noSpeech = (body.segments ?? []).map((s) => s.no_speech_prob ?? 0);
    const avgNoSpeech = noSpeech.length ? noSpeech.reduce((a, b) => a + b, 0) / noSpeech.length : 0.1;

    return {
      text: body.text.trim(),
      segments,
      language: body.language ?? 'en',
      durationSec: body.duration ?? segments.at(-1)?.endSec ?? 0,
      confidence: Math.max(0.5, 1 - avgNoSpeech),
      provider: this.name,
    };
  }
}

/** Which command-line Whisper is being driven; their arguments differ. */
export type WhisperFlavor = 'openai-whisper' | 'faster-whisper' | 'whisper-cpp';

export interface WhisperCommand {
  bin: string;
  /** Arguments before the audio path, e.g. `--from openai-whisper whisper` for uvx. */
  prefixArgs: string[];
  flavor: WhisperFlavor;
  /** Human label for Settings and logs. */
  label: string;
}

/** Infers the CLI dialect from the binary name. */
export function whisperFlavorFor(bin: string): WhisperFlavor {
  const base = path.basename(bin).toLowerCase();
  if (base.includes('faster-whisper') || base.includes('ctranslate2')) return 'faster-whisper';
  if (base.includes('whisper-cli') || base.includes('whisper-cpp') || base === 'main') return 'whisper-cpp';
  return 'openai-whisper';
}

/**
 * The arguments each Whisper CLI needs to write `<stem>.json` into `outDir`.
 *
 * openai-whisper and the faster-whisper CLIs (whisper-ctranslate2,
 * faster-whisper-xxl) share argparse-style flags, but differ on the CPU
 * precision switch: openai-whisper wants `--fp16 False` to avoid a slow
 * fallback warning, while faster-whisper rejects `--fp16` and takes
 * `--compute_type`. whisper.cpp uses short flags and an output prefix.
 */
export function whisperArgs(command: WhisperCommand, audioPath: string, model: string, outDir: string): string[] {
  const stem = path.basename(audioPath, path.extname(audioPath));
  switch (command.flavor) {
    case 'whisper-cpp':
      return [...command.prefixArgs, '-m', model, '-f', audioPath, '-oj', '-of', path.join(outDir, stem)];
    case 'faster-whisper':
      return [
        ...command.prefixArgs,
        audioPath,
        '--model',
        model,
        '--compute_type',
        'int8',
        '--output_format',
        'json',
        '--output_dir',
        outDir,
      ];
    default:
      return [
        ...command.prefixArgs,
        audioPath,
        '--model',
        model,
        '--fp16',
        'False',
        '--output_format',
        'json',
        '--output_dir',
        outDir,
      ];
  }
}

/** Reads the JSON any of the supported CLIs writes. */
export function parseWhisperJson(raw: unknown): { text: string; language: string; segments: AsrSegment[] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw as {
    text?: string;
    language?: string;
    segments?: { start: number; end: number; text: string }[];
    // whisper.cpp
    result?: { language?: string };
    transcription?: { offsets?: { from: number; to: number }; text: string }[];
  };
  if (Array.isArray(body.transcription)) {
    const segments = body.transcription.map((entry) => ({
      startSec: (entry.offsets?.from ?? 0) / 1000,
      endSec: (entry.offsets?.to ?? 0) / 1000,
      text: entry.text.trim(),
    }));
    return {
      text: segments.map((segment) => segment.text).join(' ').trim(),
      language: body.result?.language ?? 'en',
      segments,
    };
  }
  const segments: AsrSegment[] = (body.segments ?? []).map((s) => ({ startSec: s.start, endSec: s.end, text: s.text.trim() }));
  const text = (body.text ?? segments.map((segment) => segment.text).join(' ')).trim();
  return { text, language: body.language ?? 'en', segments };
}

/** A local Whisper CLI producing a JSON sidecar. Free; needs ffmpeg. */
export class LocalWhisperProvider implements AsrProvider {
  readonly name = 'whisper-local';
  readonly live = true;
  readonly command: WhisperCommand;

  constructor(command?: WhisperCommand) {
    const bin = config().whisperBin;
    this.command = command ?? { bin, prefixArgs: [], flavor: whisperFlavorFor(bin), label: bin };
  }

  async transcribe(audioPath: string): Promise<AsrResult | null> {
    const cfg = config();
    const outDir = path.dirname(audioPath);
    const code = await run(this.command.bin, whisperArgs(this.command, audioPath, cfg.whisperModel, outDir), 30 * 60_000);
    if (code !== 0) {
      log.error('local whisper exited with an error', { command: this.command.label, code });
      return null;
    }

    const jsonPath = path.join(outDir, `${path.basename(audioPath, path.extname(audioPath))}.json`);
    try {
      const parsed = parseWhisperJson(JSON.parse(await fs.readFile(jsonPath, 'utf8')));
      if (!parsed) return null;
      return {
        text: parsed.text,
        segments: parsed.segments,
        language: parsed.language,
        durationSec: parsed.segments.at(-1)?.endSec ?? 0,
        confidence: 0.85,
        provider: this.name,
      };
    } catch (err) {
      log.error('could not read local whisper output', { error: errorMessage(err) });
      return null;
    }
  }
}

/**
 * ASR_PROVIDER=auto found nothing. Not live, and says exactly what to install,
 * so a clip with no captions becomes a typed setup failure — never "no insight".
 */
export class UnconfiguredAsrProvider implements AsrProvider {
  readonly name = 'none';
  readonly live = false;
  async transcribe(): Promise<AsrResult | null> {
    return null;
  }
}

export const ASR_SETUP_HINT =
  'Install a free local Whisper (install uv, which runs `uvx --from openai-whisper whisper` on demand, or ' +
  '`pip install openai-whisper`, plus ffmpeg), or set OPENAI_API_KEY.';

/** AssemblyAI Universal — chosen when hallucination rate matters most. */
class AssemblyAiProvider implements AsrProvider {
  readonly name = 'assemblyai';
  readonly live = true;
  constructor(private apiKey: string) {}

  async transcribe(audioPath: string): Promise<AsrResult | null> {
    const buffer = await fs.readFile(audioPath);
    const upload = await fetch('https://api.assemblyai.com/v2/upload', {
      method: 'POST',
      headers: { authorization: this.apiKey },
      body: buffer,
    });
    if (!upload.ok) return null;
    const { upload_url: uploadUrl } = (await upload.json()) as { upload_url: string };

    const created = await fetch('https://api.assemblyai.com/v2/transcript', {
      method: 'POST',
      headers: { authorization: this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ audio_url: uploadUrl }),
    });
    if (!created.ok) return null;
    const { id: transcriptId } = (await created.json()) as { id: string };

    // Poll to completion; short-form clips finish in well under the ceiling.
    for (let attempt = 0; attempt < 60; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const poll = await fetch(`https://api.assemblyai.com/v2/transcript/${transcriptId}`, {
        headers: { authorization: this.apiKey },
      });
      if (!poll.ok) return null;
      const body = (await poll.json()) as {
        status: string;
        text?: string;
        confidence?: number;
        audio_duration?: number;
        words?: { start: number; end: number; text: string }[];
      };
      if (body.status === 'error') return null;
      if (body.status !== 'completed') continue;

      const segments: AsrSegment[] = (body.words ?? []).map((w) => ({
        startSec: w.start / 1000,
        endSec: w.end / 1000,
        text: w.text,
      }));
      return {
        text: (body.text ?? '').trim(),
        segments,
        language: 'en',
        durationSec: body.audio_duration ?? 0,
        confidence: body.confidence ?? 0.9,
        provider: this.name,
      };
    }
    return null;
  }
}

/** Deepgram Nova-3 — chosen for speed on noisy audio. */
class DeepgramProvider implements AsrProvider {
  readonly name = 'deepgram';
  readonly live = true;
  constructor(private apiKey: string) {}

  async transcribe(audioPath: string): Promise<AsrResult | null> {
    const buffer = await fs.readFile(audioPath);
    const response = await fetch('https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true', {
      method: 'POST',
      headers: { Authorization: `Token ${this.apiKey}`, 'Content-Type': 'audio/mpeg' },
      body: buffer,
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      metadata?: { duration?: number };
      results?: {
        channels?: {
          alternatives?: {
            transcript?: string;
            confidence?: number;
            words?: { start: number; end: number; word: string }[];
          }[];
        }[];
      };
    };
    const alt = body.results?.channels?.[0]?.alternatives?.[0];
    if (!alt?.transcript) return null;
    return {
      text: alt.transcript.trim(),
      segments: (alt.words ?? []).map((w) => ({ startSec: w.start, endSec: w.end, text: w.word })),
      language: 'en',
      durationSec: body.metadata?.duration ?? 0,
      confidence: alt.confidence ?? 0.88,
      provider: this.name,
    };
  }
}

function run(bin: string, args: string[], timeoutMs = 60_000): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    };
    const child = spawn(bin, args, { stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(-1);
    }, timeoutMs);
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code ?? -1));
  });
}

/**
 * Finds a local Whisper for ASR_PROVIDER=auto (RS-4), in order: an explicit
 * WHISPER_BIN, `whisper`, `faster-whisper`, then `uvx --from openai-whisper
 * whisper`. uv is only checked for presence — its first run downloads Whisper,
 * which is too slow to do as a probe.
 */
export async function detectLocalWhisper(): Promise<WhisperCommand | null> {
  const cfg = config();
  const candidates = [...new Set([...(cfg.whisperBinExplicit ? [cfg.whisperBin] : []), 'whisper', 'faster-whisper'])];
  for (const bin of candidates) {
    if ((await run(bin, ['--help'], 20_000)) === 0) {
      return { bin, prefixArgs: [], flavor: whisperFlavorFor(bin), label: bin };
    }
  }
  if ((await run(cfg.uvxBin, ['--version'], 10_000)) === 0) {
    return {
      bin: cfg.uvxBin,
      prefixArgs: ['--from', 'openai-whisper', 'whisper'],
      flavor: 'openai-whisper',
      label: 'uvx --from openai-whisper whisper',
    };
  }
  return null;
}

let cached: AsrProvider | null = null;

/**
 * The speech-to-text provider, resolving ASR_PROVIDER=auto (RS-4): OpenAI when
 * a key is set, else a detected local Whisper, else a not-live provider that
 * produces a typed setup failure. Prefer this over `asr()` anywhere async.
 */
export async function resolveAsr(): Promise<AsrProvider> {
  if (cached) return cached;
  const cfg = config();
  if (cfg.asrProvider !== 'auto') return asr();
  if (cfg.openaiApiKey) {
    cached = new OpenAiAsrProvider(cfg.openaiApiKey);
  } else {
    const whisper = await detectLocalWhisper();
    cached = whisper ? new LocalWhisperProvider(whisper) : new UnconfiguredAsrProvider();
    if (!whisper) log.warn('no speech-to-text available', { hint: ASR_SETUP_HINT });
  }
  return cached;
}

/** One line for Settings: which provider is live and how it runs. */
export async function describeAsr(): Promise<{ provider: string; live: boolean; detail: string; mode: string }> {
  const provider = await resolveAsr();
  const mode = config().asrProvider;
  if (provider instanceof LocalWhisperProvider) {
    return { provider: provider.name, live: true, mode, detail: `${provider.command.label} · model ${config().whisperModel}` };
  }
  if (!provider.live) return { provider: provider.name, live: false, mode, detail: ASR_SETUP_HINT };
  return { provider: provider.name, live: true, mode, detail: provider.name === 'openai' ? 'OpenAI Whisper API (paid)' : provider.name };
}

/**
 * Synchronous accessor. Under `auto` it can only answer from a previous
 * `resolveAsr()` (or the OpenAI key); before that it reports not-live.
 */
export function asr(): AsrProvider {
  if (cached) return cached;
  const cfg = config();
  switch (cfg.asrProvider) {
    case 'auto':
      if (cfg.openaiApiKey) {
        cached = new OpenAiAsrProvider(cfg.openaiApiKey);
        return cached;
      }
      return new UnconfiguredAsrProvider();
    case 'openai':
      cached = cfg.openaiApiKey ? new OpenAiAsrProvider(cfg.openaiApiKey) : new StubAsrProvider();
      break;
    case 'whisper-local':
      cached = new LocalWhisperProvider();
      break;
    case 'assemblyai':
      cached = cfg.assemblyAiApiKey ? new AssemblyAiProvider(cfg.assemblyAiApiKey) : new StubAsrProvider();
      break;
    case 'deepgram':
      cached = cfg.deepgramApiKey ? new DeepgramProvider(cfg.deepgramApiKey) : new StubAsrProvider();
      break;
    default:
      cached = new StubAsrProvider();
  }
  if (!cached.live) log.warn('speech-to-text is not configured — the ASR step will be skipped');
  return cached;
}

export function resetAsr(): void {
  cached = null;
}

export function setAsrForTesting(provider: AsrProvider | null): void {
  cached = provider;
}
