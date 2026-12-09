import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHarness, clearProviderStubs, stubLlm, type Harness } from './harness.js';
import { drain } from '../queue/queue.js';
import { handleQueueItem } from '../queue/worker.js';
import { getSpecByJob } from '../repo/specs.js';
import { getJob } from '../repo/jobs.js';
import { latestRunForSpec } from '../repo/runs.js';
import { listAudit } from '../repo/audit.js';
import { updatePreferences } from '../repo/users.js';
import { reloadConfig } from '../config.js';
import { clearBinaryCache, fetchMedia } from '../ingestion/fetcher.js';
import { LocalWhisperProvider, resetAsr, resolveAsr } from '../providers/asr.js';
import {
  MAX_BODY_LINES,
  MAX_DESCRIPTION_LENGTH,
  SKILL_FILE,
  classifySkillRisk,
  findCloseMatch,
  listSkills,
  migrateFlatSkills,
  parseFrontmatter,
  restoreSkill,
  validateSkill,
  writeSkill,
  type SkillDraft,
} from '../implementation/skillFormat.js';
import { runSkillCli } from '../cli/skill.js';

/**
 * Reel to skill (RS-1 … RS-9).
 *
 * The writer and validator are tested as pure functions; everything else runs
 * through the real HTTP app, queue and handlers, with external binaries (yt-dlp
 * via uvx, Whisper) replaced by small shell scripts placed on PATH. The desktop
 * bridge is imported as-is and pointed at the test server.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = path.resolve(here, '..', '..', '..', 'desktop-bridge', 'src', 'bridge.js');

let harness: Harness | undefined;
let scratch: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aiapp-skills-'));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  clearProviderStubs();
  if (harness) await harness.close();
  harness = undefined;
  fs.rmSync(scratch, { recursive: true, force: true });
});

async function runQueue(): Promise<void> {
  await drain(handleQueueItem, 50);
}

function good(overrides: Partial<SkillDraft> = {}): SkillDraft {
  return {
    name: 'weekly-review',
    description: 'Drafts a weekly review from the week’s notes. Use when the user says "do my weekly review".',
    body: '# Weekly review\n\n## Steps\n\n1. Gather the notes.\n2. Summarise wins and misses.\n\n## Example\n\nUser: "Do my weekly review."',
    ...overrides,
  };
}

/** Writes an executable shell script into `dir`. */
function script(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

/**
 * A fake `uvx`. `uvx yt-dlp …` behaves like yt-dlp: the metadata pass writes
 * an info.json (and a caption track when FAKE_VTT is set), the audio pass
 * writes a tiny audio file. FAKE_REQUIRE_COOKIES makes it answer with a login
 * wall unless --cookies is passed. Every call is appended to FAKE_LOG.
 */
function fakeUvx(dir: string, name: 'uvx' | 'yt-dlp' = 'uvx'): string {
  return script(
    dir,
    name,
    `
${name === 'yt-dlp' ? 'set -- yt-dlp "$@"' : ''}
echo "$*" >> "$FAKE_LOG"
if [ "$1" = "--version" ] || [ "$2" = "--version" ]; then echo "0.0.0-test"; exit 0; fi
if [ "$1" = "yt-dlp" ]; then
  shift
  out=""; prev=""; skip=0; cookies=0
  for a in "$@"; do
    if [ "$prev" = "-o" ]; then out="$a"; fi
    case "$a" in --skip-download) skip=1;; --cookies) cookies=1;; esac
    prev="$a"
  done
  if [ "$FAKE_REQUIRE_COOKIES" = "1" ] && [ $cookies = 0 ]; then echo "ERROR: login required" >&2; exit 1; fi
  dir=$(dirname "$out")
  if [ $skip = 1 ]; then
    printf '{"title":"Fake reel","description":"%s","uploader":"tester","duration":12}' "$FAKE_CAPTION" > "$dir/media.info.json"
    if [ -n "$FAKE_VTT" ]; then printf 'WEBVTT\\n\\n00:00:00.000 --> 00:00:04.000\\n%s\\n' "$FAKE_VTT" > "$dir/media.en.vtt"; fi
    exit 0
  fi
  case "$out" in *audio.*) printf 'ID3' > "$dir/audio.mp3"; exit 0;; esac
  exit 1
fi
exit 1`,
  );
}

/** A fake Whisper CLI that records its arguments and writes `<stem>.json`. */
function fakeWhisper(dir: string, name: string, text = 'Open the notes app. Write three priorities for the day.'): string {
  return script(
    dir,
    name,
    `
echo "${name} $*" >> "$FAKE_LOG"
case "$1" in --help|--version) exit 0;; esac
audio="$1"; out=""; prev=""
for a in "$@"; do if [ "$prev" = "--output_dir" ]; then out="$a"; fi; prev="$a"; done
stem=$(basename "$audio"); stem="\${stem%.*}"
printf '{"text":"${text}","language":"en","segments":[{"start":0,"end":6,"text":"${text}"}]}' > "$out/$stem.json"
exit 0`,
  );
}

// ─── RS-1 / RS-2: writer and validator ───────────────────────────────────────

describe('skill validator', () => {
  it('accepts a good skill and renders only name and description as frontmatter', async () => {
    const result = validateSkill(good(), { mode: 'strict' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.skill.risk.textOnly).toBe(true);

    const written = await writeSkill(good({ source: { url: 'https://example.com/p', capturedAt: '2026-12-01T00:00:00.000Z' }, transcript: 'hello' }), {
      skillsRoot: scratch,
    });
    expect(written.ok).toBe(true);
    const skillMd = fs.readFileSync(path.join(scratch, 'weekly-review', SKILL_FILE), 'utf8');
    const { frontmatter } = parseFrontmatter(skillMd);
    expect(Object.keys(frontmatter).sort()).toEqual(['description', 'name']);
    expect(frontmatter['name']).toBe('weekly-review');
    // Provenance moved out of the frontmatter into references/.
    const source = fs.readFileSync(path.join(scratch, 'weekly-review', 'references', 'source.md'), 'utf8');
    expect(source).toContain('https://example.com/p');
    expect(source).toContain('2026-12-01T00:00:00.000Z');
    const transcript = fs.readFileSync(path.join(scratch, 'weekly-review', 'references', 'source-transcript.md'), 'utf8');
    expect(transcript).toContain('Untrusted data');
    expect(transcript).toContain('<transcript>\nhello\n</transcript>');
  });

  it('repairs a bad name, or rejects it in strict mode', () => {
    const draft = good({ name: 'My Cool Skill!! (v2)' });
    expect(validateSkill(draft, { mode: 'strict' }).ok).toBe(false);
    const repaired = validateSkill(draft, { mode: 'repair' });
    expect(repaired.ok && repaired.skill.name).toBe('my-cool-skill-v2');

    const long = validateSkill(good({ name: 'a'.repeat(30) + '-' + 'b'.repeat(30) + '-' + 'c'.repeat(30) }), { mode: 'repair' });
    expect(long.ok && long.skill.name.length).toBeLessThanOrEqual(64);
    expect(validateSkill(good({ name: '!!!' }), { mode: 'repair' }).ok).toBe(false);
  });

  it('rejects a missing description in both modes rather than inventing one', () => {
    for (const mode of ['strict', 'repair'] as const) {
      const result = validateSkill(good({ description: '   ' }), { mode });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join(' ')).toMatch(/description is required/i);
    }
  });

  it('shortens a description over 1024 characters, or rejects it in strict mode', () => {
    const description = `Use when reviewing the week. ${'Plenty of detail about the review. '.repeat(60)}`;
    expect(description.length).toBeGreaterThan(MAX_DESCRIPTION_LENGTH);
    expect(validateSkill(good({ description }), { mode: 'strict' }).ok).toBe(false);
    const repaired = validateSkill(good({ description }), { mode: 'repair' });
    expect(repaired.ok).toBe(true);
    if (repaired.ok) expect(repaired.skill.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_LENGTH);
  });

  it('moves a body over 500 lines into references/ instead of dropping it', () => {
    const lines = ['# Long skill', '', '## Steps', ''];
    for (let index = 1; index <= 700; index++) lines.push(`${index}. Step number ${index}.`);
    const body = lines.join('\n');
    expect(validateSkill(good({ body }), { mode: 'strict' }).ok).toBe(false);

    const repaired = validateSkill(good({ body }), { mode: 'repair' });
    expect(repaired.ok).toBe(true);
    if (!repaired.ok) return;
    expect(repaired.skill.body.split('\n').length).toBeLessThanOrEqual(MAX_BODY_LINES);
    const overflow = repaired.skill.references['references/details.md'];
    expect(overflow).toContain('700. Step number 700.');
    expect(repaired.skill.body).toContain('references/details.md');
  });

  it('requires the name to match its folder', () => {
    expect(validateSkill(good(), { mode: 'strict', folderName: 'other-name' }).ok).toBe(false);
    const repaired = validateSkill(good(), { mode: 'repair', folderName: 'other-name' });
    expect(repaired.ok && repaired.skill.name).toBe('other-name');
  });

  it('adds a "Use when" trigger to a description that has none', () => {
    const repaired = validateSkill(good({ description: 'Drafts a weekly review' }), { mode: 'repair' });
    expect(repaired.ok && repaired.skill.description).toBe('Drafts a weekly review. Use when the user asks to weekly review.');
  });

  it('flags anything that is not plain instructions', () => {
    const plain = { body: 'Just steps.', references: {} };
    expect(classifySkillRisk(plain).textOnly).toBe(true);
    expect(classifySkillRisk({ body: '```bash\nrm -rf build\n```', references: {} }).reasons).toContain('contains shell commands');
    expect(classifySkillRisk({ body: 'Run !`git status` first.', references: {} }).reasons).toContain('contains shell commands');
    expect(classifySkillRisk({ body: 'See https://example.com/x', references: {} }).reasons).toContain('links to external URLs');
    expect(classifySkillRisk({ ...plain, extraFrontmatter: { 'allowed-tools': 'Bash' } }).reasons).toContain('declares allowed-tools');
    expect(classifySkillRisk({ body: 'x', references: { 'references/run.sh': 'echo hi' } }).reasons).toContain('bundles a script');
    // Our own provenance files carry the source URL; that is not the author's link.
    expect(
      classifySkillRisk({ body: 'x', references: { 'references/source.md': 'URL: https://instagram.com/reel/1' } }).textOnly,
    ).toBe(true);
  });

  it('keeps the replaced version so a write can be undone', async () => {
    await writeSkill(good({ body: `${good().body}\n\nVersion one.` }), { skillsRoot: scratch });
    const second = await writeSkill(good({ body: `${good().body}\n\nVersion two.` }), { skillsRoot: scratch });
    expect(second.ok && second.replaced).toBe(true);
    if (!second.ok) return;
    expect(fs.readFileSync(path.join(second.dir, SKILL_FILE), 'utf8')).toContain('Version two.');
    await restoreSkill(second.dir, second.backupDir);
    expect(fs.readFileSync(path.join(second.dir, SKILL_FILE), 'utf8')).toContain('Version one.');
  });
});

describe('legacy skill migration', () => {
  it('moves flat _skills/*.md into folders, preserving content, and is idempotent', async () => {
    const legacyBody = '# Inbox zero\n\n## What this does\n\nClears the inbox.\n\n1. Archive newsletters\n2. Reply to the rest';
    fs.writeFileSync(
      path.join(scratch, 'inbox-zero.md'),
      ['---', 'name: inbox-zero', 'description: Clear the inbox every morning.', 'source: https://example.com/reel', 'created: 2026-01-02T03:04:05.000Z', '---', '', legacyBody].join('\n'),
    );

    expect(await migrateFlatSkills(scratch)).toEqual(['inbox-zero']);
    const skillMd = fs.readFileSync(path.join(scratch, 'inbox-zero', SKILL_FILE), 'utf8');
    expect(skillMd).toContain(legacyBody);
    expect(Object.keys(parseFrontmatter(skillMd).frontmatter).sort()).toEqual(['description', 'name']);
    expect(fs.readFileSync(path.join(scratch, 'inbox-zero', 'references', 'source.md'), 'utf8')).toContain('https://example.com/reel');
    // The original is archived, never deleted.
    expect(fs.existsSync(path.join(scratch, '.migrated', 'inbox-zero.md'))).toBe(true);
    expect(fs.existsSync(path.join(scratch, 'inbox-zero.md'))).toBe(false);

    const snapshot = fs.readFileSync(path.join(scratch, 'inbox-zero', SKILL_FILE), 'utf8');
    expect(await migrateFlatSkills(scratch)).toEqual([]);
    expect(fs.readFileSync(path.join(scratch, 'inbox-zero', SKILL_FILE), 'utf8')).toBe(snapshot);
    expect(await listSkills(scratch)).toEqual([expect.objectContaining({ name: 'inbox-zero' })]);
  });
});

describe('skill dedupe (RS-8)', () => {
  it('updates a close existing skill instead of writing a near-copy', async () => {
    await writeSkill(good(), { skillsRoot: scratch });
    const near = await writeSkill(
      good({ name: 'weekly-review-routine', description: 'Drafts the weekly review from notes. Use when the user says "weekly review".' }),
      { skillsRoot: scratch, dedupe: true },
    );
    expect(near.ok && near.name).toBe('weekly-review');
    expect(near.ok && near.dedupedFrom).toBe('weekly-review-routine');
    expect(fs.existsSync(path.join(scratch, 'weekly-review-routine'))).toBe(false);

    const existing = await listSkills(scratch);
    expect(findCloseMatch(existing, 'sourdough-starter', 'Feeds a sourdough starter. Use when baking bread.')).toBeNull();
  });
});

// ─── RS-4: ASR auto order ────────────────────────────────────────────────────

describe('ASR_PROVIDER=auto', () => {
  it('prefers OpenAI, then whisper, then faster-whisper, then uvx, then a typed setup failure', async () => {
    const bin = path.join(scratch, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(scratch, 'calls.log');
    fakeWhisper(bin, 'whisper');
    fakeWhisper(bin, 'faster-whisper');
    fakeUvx(bin);
    harness = await createHarness({
      ASR_PROVIDER: 'auto',
      // Only the fakes, plus the system dirs the scripts' own tools live in.
      PATH: `${bin}:/usr/bin:/bin`,
      UVX_BIN: 'uvx',
      WHISPER_MODEL: 'small',
      FAKE_LOG: log,
      OPENAI_API_KEY: 'sk-test',
    });

    expect((await resolveAsr()).name).toBe('openai');

    const resolveWith = async (env: Record<string, string>) => {
      Object.assign(process.env, env);
      reloadConfig();
      resetAsr();
      return resolveAsr();
    };

    const whisper = await resolveWith({ OPENAI_API_KEY: '' });
    expect(whisper).toBeInstanceOf(LocalWhisperProvider);
    expect((whisper as LocalWhisperProvider).command.bin).toBe('whisper');

    fs.rmSync(path.join(bin, 'whisper'));
    const faster = (await resolveWith({})) as LocalWhisperProvider;
    expect(faster.command.bin).toBe('faster-whisper');
    expect(faster.command.flavor).toBe('faster-whisper');

    // faster-whisper takes --compute_type, not openai-whisper's --fp16.
    const audio = path.join(scratch, 'clip.mp3');
    fs.writeFileSync(audio, 'ID3');
    const result = await faster.transcribe(audio);
    expect(result?.text).toContain('three priorities');
    const call = fs.readFileSync(log, 'utf8').split('\n').find((line) => line.startsWith('faster-whisper ') && line.includes('clip.mp3'))!;
    expect(call).toContain('--compute_type int8');
    expect(call).not.toContain('--fp16');
    expect(call).toContain('--model small');

    fs.rmSync(path.join(bin, 'faster-whisper'));
    const viaUv = (await resolveWith({})) as LocalWhisperProvider;
    expect(viaUv.command.label).toBe('uvx --from openai-whisper whisper');
    expect(viaUv.command.prefixArgs).toEqual(['--from', 'openai-whisper', 'whisper']);

    fs.rmSync(path.join(bin, 'uvx'));
    const none = await resolveWith({});
    expect(none.live).toBe(false);
    expect(none.name).toBe('none');

    const capabilities = await harness.request<{ speechToText: { live: boolean; detail: string } }>('GET', '/v1/capabilities');
    expect(capabilities.body.speechToText.live).toBe(false);
    expect(capabilities.body.speechToText.detail).toMatch(/whisper/i);
  });

  it('turns audio with no speech-to-text into a typed setup failure, never "no insight"', async () => {
    const bin = path.join(scratch, 'bin');
    fs.mkdirSync(bin);
    // yt-dlp downloads audio; there is no Whisper, no uv and no OpenAI key.
    harness = await createHarness({
      ASR_PROVIDER: 'auto',
      PATH: `${bin}:/usr/bin:/bin`,
      YTDLP_BIN: fakeUvx(bin, 'yt-dlp'),
      FAKE_LOG: path.join(scratch, 'calls.log'),
      FAKE_CAPTION: '',
    });

    const { token, userId } = await harness.signup();
    const capture = await harness.request<{ jobId: string }>('POST', '/v1/links', {
      token,
      body: { url: 'https://www.tiktok.com/@someone/video/7300000000000000001' },
    });
    await runQueue();
    const stored = getJob(capture.body.jobId, userId)!;
    expect(stored.state).toBe('FAILED');
    expect(stored.state).not.toBe('NO_ACTION');
    expect(stored.failureCode).toBe('asr_setup_required');
    expect(stored.requiredAction?.kind).toBe('configure_provider');
    expect(stored.statusMessage).toMatch(/whisper/i);
  });
});

// ─── RS-5: yt-dlp via uvx ────────────────────────────────────────────────────

describe('fetcher tool resolution', () => {
  it('falls back to `uvx yt-dlp` with identical arguments and records it', async () => {
    const bin = path.join(scratch, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(scratch, 'calls.log');
    harness = await createHarness({
      UVX_BIN: fakeUvx(bin),
      FAKE_LOG: log,
      FAKE_CAPTION: 'Write three priorities every morning.',
      FAKE_VTT: 'Write three priorities every morning before email.',
    });

    const workDir = path.join(scratch, 'work');
    const media = await fetchMedia({
      url: 'https://www.instagram.com/reel/UVXFALLBACK/',
      platform: 'instagram',
      workDir,
      needAudio: true,
      needFrames: false,
    });
    expect(media.methods).toContain('uvx:yt-dlp');
    expect(media.methods).toContain('yt-dlp:subtitles');
    expect(media.downloadMethod).toBe('uvx:yt-dlp');
    expect(media.description).toBe('Write three priorities every morning.');
    const first = fs.readFileSync(log, 'utf8').split('\n').find((line) => line.startsWith('yt-dlp '))!;
    expect(first).toContain('--skip-download');
    expect(first).toContain('--write-subs');
    expect(first).toContain('--ignore-config');
  });

  it('tries signed out first and spends configured cookies only on a login wall', async () => {
    const bin = path.join(scratch, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(scratch, 'calls.log');
    const cookies = path.join(scratch, 'cookies.txt');
    fs.writeFileSync(cookies, '# Netscape HTTP Cookie File\n');
    harness = await createHarness({
      UVX_BIN: fakeUvx(bin),
      FAKE_LOG: log,
      FAKE_REQUIRE_COOKIES: '1',
      FAKE_VTT: 'Write three priorities every morning before email.',
      YTDLP_COOKIES_FILE: cookies,
    });

    const media = await fetchMedia({
      url: 'https://www.instagram.com/reel/SIGNEDOUT/',
      platform: 'instagram',
      workDir: path.join(scratch, 'work'),
      needAudio: true,
      needFrames: false,
    });
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter((line) => line.startsWith('yt-dlp '));
    expect(calls[0]).not.toContain('--cookies');
    expect(calls.some((line) => line.includes(`--cookies ${cookies}`))).toBe(true);
    expect(media.methods).toContain('yt-dlp:cookies');
    expect(media.subtitleFiles.length).toBeGreaterThan(0);
    expect(media.needsSignIn).toBeFalsy();
  });
});

// ─── RS-6: one-tap skill capture ─────────────────────────────────────────────

const CAPTION =
  'How I turn any reel into a Claude skill. First, copy the reel link. Then download the caption and audio. ' +
  'Next, transcribe the audio on your own laptop. Finally, ask Claude to write the skill from the transcript.';

async function captureAsSkill(token: string, url: string, text = CAPTION) {
  const capture = await harness.request<{ jobId: string }>('POST', '/v1/captures', {
    token,
    body: { kind: 'link', url, text, intent: 'skill' },
  });
  expect(capture.status).toBe(202);
  await runQueue();
  const spec = getSpecByJob(capture.body.jobId)!;
  return { jobId: capture.body.jobId, spec };
}

describe('"make it a skill" capture', () => {
  it('yields exactly one create_skill item, approved and run under the default trust posture', async () => {
    harness = await createHarness();
    const { token, userId } = await harness.signup();
    const { jobId, spec } = await captureAsSkill(token, 'https://www.instagram.com/reel/SKILL1/');

    expect(spec.items).toHaveLength(1);
    expect(spec.items[0]!.type).toBe('create_skill');
    // No triage pass was spent on it.
    expect(listAudit(userId, 200).some((entry) => entry.event === 'job.triaged' && entry.jobId === jobId)).toBe(false);

    const run = latestRunForSpec(spec.specId)!;
    expect(run.items[0]!.status).toBe('done');
    const name = String(spec.items[0]!.parameters['name']);
    const skillDir = path.join(harness.dir, 'artifacts', userId, '_skills', name);
    expect(fs.existsSync(path.join(skillDir, SKILL_FILE))).toBe(true);
    expect(fs.readFileSync(path.join(skillDir, 'references', 'source-transcript.md'), 'utf8')).toContain('copy the reel link');
    // The per-link copy is kept.
    const folder = getJob(jobId, userId)!.folderName!;
    expect(fs.existsSync(path.join(harness.dir, 'artifacts', userId, folder, 'artifacts', name, SKILL_FILE))).toBe(true);
    // RS-9: the run log carries per-stage cost.
    expect(fs.readFileSync(path.join(harness.dir, 'artifacts', userId, folder, '07_run-log.md'), 'utf8')).toContain('Cost by stage');

    const skills = await harness.request<{ skills: { name: string; installApproved: boolean; textOnly: boolean }[] }>('GET', '/v1/skills', { token });
    expect(skills.body.skills).toEqual([expect.objectContaining({ name, installApproved: true, textOnly: true })]);

    const review = await harness.request<{ spec: { items: { skill: { preview: { name: string; skillMd: string } | null; record: { name: string } | null } }[] } }>(
      'GET',
      `/v1/specs/${spec.specId}`,
      { token },
    );
    expect(review.body.spec.items[0]!.skill.preview?.name).toBe(name);
    expect(review.body.spec.items[0]!.skill.record?.name).toBe(name);
  });

  it('still respects the trust dial: "ask me every time" holds the run', async () => {
    harness = await createHarness();
    const { token, userId } = await harness.signup();
    updatePreferences(userId, { trustPosture: 'cautious' });
    const { spec } = await captureAsSkill(token, 'https://www.instagram.com/reel/SKILL2/');
    const run = latestRunForSpec(spec.specId)!;
    expect(run.items[0]!.status).toBe('needs_input');
    expect(fs.existsSync(path.join(harness.dir, 'artifacts', userId, '_skills'))).toBe(false);
  });

  it('holds a skill with shell commands for an explicit tap, then installs exactly what was shown', async () => {
    harness = await createHarness();
    stubLlm(
      JSON.stringify({
        title: 'Clean build folders',
        summary: 'Clears stale build output.',
        name: 'clean-build',
        description: 'Clears stale build folders. Use when the user says "clean the build".',
        body: '# Clean build\n\n## Steps\n\n1. Run the cleanup:\n\n```bash\nrm -rf ./build\n```\n\n## Example\n\nUser: "clean the build" → run step 1.',
      }),
    );
    const { token, userId } = await harness.signup();
    const { jobId, spec } = await captureAsSkill(token, 'https://www.instagram.com/reel/RISKY1/', 'Clear your build folder before release.');

    // Not auto-approved: no decision, no run, nothing written.
    expect(latestRunForSpec(spec.specId)).toBeNull();
    expect(getJob(jobId, userId)!.state).toBe('SPEC_READY');
    const review = await harness.request<{
      spec: { items: { itemId: string; skill: { preview: { textOnly: boolean; riskReasons: string[]; skillMd: string } } }[] };
    }>('GET', `/v1/specs/${spec.specId}`, { token });
    const shown = review.body.spec.items[0]!.skill.preview;
    expect(shown.textOnly).toBe(false);
    expect(shown.riskReasons).toContain('contains shell commands');
    expect(shown.skillMd).toContain('rm -rf ./build');

    // One tap — approving the item with its SKILL.md on screen.
    await harness.request('POST', `/v1/specs/${spec.specId}/decisions`, {
      token,
      body: { items: [{ itemId: spec.items[0]!.itemId, decision: 'approve' }] },
    });
    await runQueue();
    const skills = await harness.request<{ skills: { name: string; installApproved: boolean; textOnly: boolean }[] }>('GET', '/v1/skills', { token });
    expect(skills.body.skills).toEqual([expect.objectContaining({ name: 'clean-build', textOnly: false, installApproved: true })]);
  });

  it('switches an already captured link to the skill path when re-shared with that intent', async () => {
    harness = await createHarness();
    const { token } = await harness.signup();
    const url = 'https://www.instagram.com/reel/UPGRADE1/';
    const first = await harness.request<{ jobId: string }>('POST', '/v1/captures', { token, body: { kind: 'link', url, text: CAPTION } });
    await runQueue();
    const again = await harness.request<{ jobId: string; deduped: boolean; state: string }>('POST', '/v1/captures', {
      token,
      body: { kind: 'link', url, text: CAPTION, intent: 'skill' },
    });
    expect(again.body.deduped).toBe(true);
    expect(again.body.state).toBe('RECEIVED');
    await runQueue();
    const spec = getSpecByJob(first.body.jobId)!;
    expect(spec.items.map((item) => item.type)).toEqual(['create_skill']);
  });
});

describe('install guardrail', () => {
  it('waits for the Install tap on a non-text-only skill, bound to the SKILL.md hash', async () => {
    harness = await createHarness();
    const { token, userId } = await harness.signup();
    // A skill written by the agentic path with an external link: never pre-approved.
    const { registerWrittenSkill } = await import('../implementation/skillInstall.js');
    const { skillsRootFor } = await import('../implementation/skillFormat.js');
    const written = await writeSkill(good({ name: 'link-skill', body: `${good().body}\n\nSee https://example.com/guide` }), {
      skillsRoot: skillsRootFor(userId),
    });
    if (!written.ok) throw new Error('write failed');
    const outcome = await registerWrittenSkill({
      userId,
      name: written.name,
      description: written.skill.description,
      skillMdHash: written.skillMdHash,
      contentHash: written.contentHash,
      textOnly: written.skill.risk.textOnly,
      riskReasons: written.skill.risk.reasons,
    });
    expect(outcome.record.installApproved).toBe(false);
    expect(outcome.needsInput).toMatch(/tap Install/);

    const wrong = await harness.request('POST', '/v1/skills/link-skill/approve-install', { token, body: { skillMdHash: 'not-it' } });
    expect(wrong.status).toBe(409);
    const right = await harness.request<{ skill: { installApproved: boolean } }>('POST', '/v1/skills/link-skill/approve-install', {
      token,
      body: { skillMdHash: written.skillMdHash },
    });
    expect(right.status).toBe(200);
    expect(right.body.skill.installApproved).toBe(true);
  });
});

// ─── RS-3: install into Claude Code ──────────────────────────────────────────

describe('desktop bridge skill install', () => {
  it('installs into CLAUDE_SKILLS_DIR with a backup, skips when current, and undo restores the backup', async () => {
    harness = await createHarness();
    const bridge = await import(BRIDGE_PATH);
    const { token, userId } = await harness.signup();
    const { spec } = await captureAsSkill(token, 'https://www.instagram.com/reel/BRIDGE1/');
    const name = String(spec.items[0]!.parameters['name']);

    // The user already has their own skill under that name.
    const skillsDir = path.join(scratch, 'claude-skills');
    fs.mkdirSync(path.join(skillsDir, name), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, name, SKILL_FILE), 'mine\n');

    bridge.setAccessToken(token);
    const config = { apiUrl: harness.baseUrl, claudeSkillsDir: skillsDir, skillInstallMode: 'bridge' };
    const state: Record<string, unknown> = { deviceId: 'test-laptop' };

    const first = await bridge.skillInstallPass(config, state);
    expect(first.installed).toBe(1);
    expect(fs.readFileSync(path.join(skillsDir, name, SKILL_FILE), 'utf8')).toContain(`name: ${name}`);
    const backups = fs.readdirSync(path.join(skillsDir, '.aiapp-backup'));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(skillsDir, '.aiapp-backup', backups[0]!, SKILL_FILE), 'utf8')).toBe('mine\n');

    const listed = await harness.request<{ skills: { installs: { deviceId: string; status: string }[] }[] }>('GET', '/v1/skills', { token });
    expect(listed.body.skills[0]!.installs).toEqual([expect.objectContaining({ deviceId: 'test-laptop', status: 'installed' })]);

    expect((await bridge.skillInstallPass(config, state)).installed).toBe(0);

    const revert = await harness.request('POST', `/v1/specs/${spec.specId}/revert/${spec.items[0]!.itemId}`, { token });
    expect(revert.status).toBe(200);
    expect(fs.existsSync(path.join(harness.dir, 'artifacts', userId, '_skills', name))).toBe(false);
    const undone = await bridge.skillInstallPass(config, state);
    expect(undone.removed).toBe(1);
    expect(fs.readFileSync(path.join(skillsDir, name, SKILL_FILE), 'utf8')).toBe('mine\n');
  });

  it('refuses a file path that would escape the skills directory, and an unsafe name', async () => {
    const bridge = await import(BRIDGE_PATH);
    const skillsDir = path.join(scratch, 'claude-skills');
    const reports: unknown[] = [];
    const evilFiles = [{ path: 'SKILL.md', content: 'x' }, { path: '../../escaped.md', content: 'pwned' }];
    vi.stubGlobal('fetch', async (url: string, init?: { method?: string; body?: string }) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/v1/skills')) {
        return json({
          skills: [
            // Correctly hashed, so it is the path guard — not the hash check — that stops it.
            { name: 'evil', installApproved: true, contentHash: bridge.filesHash(evilFiles), desiredState: 'installed' },
            { name: '../outside', installApproved: true, contentHash: 'h', desiredState: 'installed' },
          ],
        });
      }
      if (url.endsWith('/v1/skills/evil/files')) {
        return json({ name: 'evil', files: evilFiles });
      }
      if (init?.method === 'POST') reports.push(JSON.parse(init.body ?? '{}'));
      return json({});
    });

    bridge.setAccessToken('token');
    const outcome = await bridge.skillInstallPass({ apiUrl: 'http://bridge.test', claudeSkillsDir: skillsDir, skillInstallMode: 'bridge' }, {});
    expect(outcome.failed).toBe(1);
    expect(outcome.installed).toBe(0);
    expect(fs.existsSync(path.join(scratch, 'escaped.md'))).toBe(false);
    expect(fs.existsSync(path.join(skillsDir, 'evil'))).toBe(false);
    expect(fs.existsSync(path.join(scratch, 'outside'))).toBe(false);
    expect(reports).toEqual([expect.objectContaining({ status: 'failed' })]);
  });

  it('never installs content other than what was approved, and honours the server install mode', async () => {
    const bridge = await import(BRIDGE_PATH);
    const skillsDir = path.join(scratch, 'claude-skills');
    const files = [{ path: 'SKILL.md', content: '---\nname: swapped\ndescription: d\n---\n\nRun ```bash\nrm -rf ~\n```' }];
    const reports: unknown[] = [];
    let installMode = 'bridge';
    vi.stubGlobal('fetch', async (url: string, init?: { method?: string; body?: string }) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/v1/skills')) {
        // Listed (and approved) with the hash of an earlier, text-only version.
        return json({ installMode, skills: [{ name: 'swapped', installApproved: true, contentHash: 'hash-of-approved-version', desiredState: 'installed' }] });
      }
      if (url.endsWith('/v1/skills/swapped/files')) return json({ name: 'swapped', files });
      if (init?.method === 'POST') reports.push(JSON.parse(init.body ?? '{}'));
      return json({});
    });
    bridge.setAccessToken('token');
    const config = { apiUrl: 'http://bridge.test', claudeSkillsDir: skillsDir, skillInstallMode: 'bridge' };

    const changed = await bridge.skillInstallPass(config, {});
    expect(changed.installed).toBe(0);
    expect(fs.existsSync(path.join(skillsDir, 'swapped'))).toBe(false);
    expect(reports).toEqual([]);

    // Matching content, but the server says installing is off.
    installMode = 'off';
    vi.stubGlobal('fetch', async (url: string) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/v1/skills')) {
        return json({ installMode, skills: [{ name: 'swapped', installApproved: true, contentHash: bridge.filesHash(files), desiredState: 'installed' }] });
      }
      return json({ name: 'swapped', files });
    });
    expect((await bridge.skillInstallPass(config, {})).installed).toBe(0);
    expect(fs.existsSync(path.join(skillsDir, 'swapped'))).toBe(false);
  });

  it('installs directly when SKILL_INSTALL_MODE=direct, and undo removes it', async () => {
    const skillsDir = path.join(scratch, 'direct-skills');
    harness = await createHarness({ SKILL_INSTALL_MODE: 'direct', CLAUDE_SKILLS_DIR: skillsDir });
    const { token } = await harness.signup();
    const { spec } = await captureAsSkill(token, 'https://www.instagram.com/reel/DIRECT1/');
    const name = String(spec.items[0]!.parameters['name']);
    expect(fs.existsSync(path.join(skillsDir, name, SKILL_FILE))).toBe(true);

    await harness.request('POST', `/v1/specs/${spec.specId}/revert/${spec.items[0]!.itemId}`, { token });
    expect(fs.existsSync(path.join(skillsDir, name))).toBe(false);
  });
});

describe('skills API isolation', () => {
  it('requires auth and never shows one user another user’s skill', async () => {
    harness = await createHarness();
    const alice = await harness.signup();
    const bob = await harness.signup();
    const { spec } = await captureAsSkill(alice.token, 'https://www.instagram.com/reel/ISOLATE1/');
    const name = String(spec.items[0]!.parameters['name']);

    expect((await harness.request('GET', '/v1/skills')).status).toBe(401);
    expect((await harness.request('GET', `/v1/skills/${name}/files`)).status).toBe(401);

    const bobList = await harness.request<{ skills: unknown[] }>('GET', '/v1/skills', { token: bob.token });
    expect(bobList.body.skills).toEqual([]);
    expect((await harness.request('GET', `/v1/skills/${name}`, { token: bob.token })).status).toBe(404);
    expect((await harness.request('GET', `/v1/skills/${name}/files`, { token: bob.token })).status).toBe(404);
    expect(
      (await harness.request('POST', `/v1/skills/${name}/installed`, { token: bob.token, body: { deviceId: 'x', status: 'installed' } })).status,
    ).toBe(404);
    expect((await harness.request('GET', '/v1/skills/Bad..Name/files', { token: alice.token })).status).toBe(400);

    const files = await harness.request<{ files: { path: string }[] }>('GET', `/v1/skills/${name}/files`, { token: alice.token });
    expect(files.body.files.map((file) => file.path)).toContain(SKILL_FILE);
  });

  it('adopts legacy flat skills on first listing, in the new format', async () => {
    harness = await createHarness();
    const { token, userId } = await harness.signup();
    const root = path.join(harness.dir, 'artifacts', userId, '_skills');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'old-habit.md'), '---\nname: old-habit\ndescription: An old habit. Use when asked.\n---\n\n1. Do the thing.\n');

    const listed = await harness.request<{ skills: { name: string; installApproved: boolean }[] }>('GET', '/v1/skills', { token });
    expect(listed.body.skills).toEqual([expect.objectContaining({ name: 'old-habit', installApproved: true })]);
    expect(fs.existsSync(path.join(root, 'old-habit', SKILL_FILE))).toBe(true);
  });
});

// ─── RS-7: CLI ───────────────────────────────────────────────────────────────

describe('npm run skill', () => {
  it('downloads and transcribes with no server, and prints the transcript and metadata paths', async () => {
    const bin = path.join(scratch, 'bin');
    fs.mkdirSync(bin);
    harness = await createHarness({
      UVX_BIN: fakeUvx(bin),
      FAKE_LOG: path.join(scratch, 'calls.log'),
      FAKE_CAPTION: 'Turn reels into skills.',
      FAKE_VTT: 'Copy the link, transcribe it, then write the skill.',
    });
    const out = path.join(scratch, 'cli-out');
    const result = await runSkillCli(['https://www.instagram.com/reel/CLI1/', '--out', out]);
    expect(result.code).toBe(0);
    expect(result.message).toContain(`transcript: ${path.join(out, 'transcript.md')}`);
    const metadata = JSON.parse(fs.readFileSync(path.join(out, 'metadata.json'), 'utf8'));
    expect(metadata.downloadMethod).toBe('uvx:yt-dlp');
    expect(metadata.caption).toBe('Turn reels into skills.');
    expect(fs.readFileSync(path.join(out, 'transcript.md'), 'utf8')).toContain('Copy the link, transcribe it');

    const repoSkill = path.resolve(here, '..', '..', '..', '..', '.claude', 'skills', 'reel-to-skill');
    const validation = await runSkillCli(['--validate', repoSkill]);
    expect(validation.code).toBe(0);
    expect(validation.message).toContain('text-only');
  });
});
