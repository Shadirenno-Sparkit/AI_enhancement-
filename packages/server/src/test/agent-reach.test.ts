import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reloadConfig } from '../config.js';
import { readWithAgentReach } from '../ingestion/agent-reach.js';
import { fetchMedia } from '../ingestion/fetcher.js';
import { runTranscriptWaterfall } from '../ingestion/transcript.js';

let directory: string;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'aiapp-reach-test-'));
  const cli = path.join(directory, 'agent-reach.cjs');
  await fs.writeFile(cli, `#!/usr/bin/env node
const [channel, action, target, backendFlag, backend, ...rest] = process.argv.slice(2);
if (process.env.GH_TOKEN || process.env.OPENAI_API_KEY || !process.env.HOME.startsWith(${JSON.stringify(directory)})) process.exit(1);
if (channel === 'github' && (target !== 'https://github.com/example/widget/issues/42' || backend !== 'github-api')) process.exit(1);
if (channel === 'reddit' && (target !== 'https://www.reddit.com/r/test/comments/abc123/' || backend !== 'public-web')) process.exit(1);
if (channel === 'youtube' && (target !== 'dQw4w9WgXcQ' || backendFlag !== '--lang' || backend !== 'en,en-orig')) process.exit(1);
const url = channel === 'reddit' ? 'https://www.reddit.com/r/test/comments/wrongid/' : target;
console.log(JSON.stringify({
  schema_version: 1, ok: true, channel, action,
  items: [{ title: 'Example', url, text: 'Create a reusable skill to summarize the project notes.', raw: { lang: 'en' } }]
}));
`, { mode: 0o700 });
  vi.stubEnv('AGENT_REACH_BIN', cli);
  vi.stubEnv('STORAGE_PATH', directory);
  vi.stubEnv('GH_TOKEN', 'fixture-only');
  vi.stubEnv('OPENAI_API_KEY', 'fixture-only');
  reloadConfig();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  reloadConfig();
  await fs.rm(directory, { recursive: true, force: true });
});

it('uses structured public GitHub issue text in the existing extraction pipeline', async () => {
  const media = await fetchMedia({
    url: 'https://github.com/example/widget/issues/42?utm_source=tracking&token=secret',
    platform: 'other',
    workDir: path.join(directory, 'media'),
    needAudio: false,
    needFrames: false,
  });
  const transcript = await runTranscriptWaterfall({ media, platform: 'other' });
  expect(media.methods).toEqual(['agent-reach:github:read']);
  expect(transcript.segments[0]).toMatchObject({
    text: 'Create a reusable skill to summarize the project notes.',
    provenance: 'browser_dom',
  });
});

it('uses a YouTube video ID and strips all other URL data', async () => {
  const source = await readWithAgentReach('https://youtu.be/dQw4w9WgXcQ?si=tracking', 'caption');
  expect(source).toMatchObject({ language: 'en', method: 'agent-reach:youtube:subtitle' });
});

it('rejects different posts, lookalike domains and unsupported social URLs', async () => {
  expect(await readWithAgentReach('https://old.reddit.com/r/test/comments/abc123/title/', 'page')).toBeNull();
  expect(await readWithAgentReach('https://fakeyoutube.com/watch?v=dQw4w9WgXcQ', 'caption')).toBeNull();
  expect(await readWithAgentReach('https://www.instagram.com/reel/capture/', 'page')).toBeNull();
});
