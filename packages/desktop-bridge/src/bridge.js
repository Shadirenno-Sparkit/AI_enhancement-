#!/usr/bin/env node
/**
 * AI Enhancement App — desktop bridge.
 *
 * This is the answer to open question Q1 in both documents: how the hosted
 * backend gets per-link folders onto the user's actual desktop. It is a small
 * polling client rather than a sync daemon, chosen deliberately —
 *
 *   - it needs no inbound connection, so it works behind any home network;
 *   - it only ever writes inside the folder you point it at;
 *   - it is dependency-free Node, so `node src/bridge.js` is the whole install.
 *
 * Run it on the machine where you want the files:
 *
 *   BRIDGE_TOKEN=... BRIDGE_API_URL=https://your-host npm run bridge
 *
 * Files are written to "~/Desktop/AI Enhancement App" by default, one subfolder
 * per processed link, matching Technical Specification §11.1 exactly.
 *
 * It also installs approved skills into Claude Code (RS-3): every pass asks
 * `GET /v1/skills` for skills approved for install and copies each one into
 * CLAUDE_SKILLS_DIR (default ~/.claude/skills) as `<name>/SKILL.md`. Anything
 * it would replace is first moved to `<CLAUDE_SKILLS_DIR>/.aiapp-backup/`, every
 * path goes through the same `safeJoin` guard as the folder sync, and an undo
 * in the app removes the install and restores that backup.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT_FOLDER_NAME = 'AI Enhancement App';
const STATE_FILE = '.aiapp-bridge-state.json';

function expandHome(target) {
  if (target === '~') return os.homedir();
  if (target.startsWith('~/')) return path.join(os.homedir(), target.slice(2));
  return target;
}

/** Loads config from env, falling back to a .env file beside the repo root. */
async function loadConfig() {
  const envFile = path.resolve(process.cwd(), '.env');
  if (existsSync(envFile)) {
    const contents = await fs.readFile(envFile, 'utf8');
    for (const line of contents.split('\n')) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!match) continue;
      const [, key, rawValue] = match;
      if (process.env[key] !== undefined) continue;
      process.env[key] = rawValue.replace(/^["']|["']$/g, '');
    }
  }

  const apiUrl = (process.env.BRIDGE_API_URL || 'http://localhost:4000').replace(/\/$/, '');
  const token = process.env.BRIDGE_TOKEN || '';
  const dest = path.resolve(expandHome(process.env.BRIDGE_DEST || path.join('~', 'Desktop', ROOT_FOLDER_NAME)));
  const pollSeconds = Number(process.env.BRIDGE_POLL_SECONDS || 60);
  const claudeSkillsDir = path.resolve(expandHome(process.env.CLAUDE_SKILLS_DIR || path.join('~', '.claude', 'skills')));
  const skillInstallMode = process.env.SKILL_INSTALL_MODE || 'bridge';

  return { apiUrl, token, dest, pollSeconds, claudeSkillsDir, skillInstallMode };
}

let accessToken = '';
let refreshToken = '';

/** For callers (and tests) that drive the passes directly rather than via main(). */
export function setAccessToken(token, refresh = '') {
  accessToken = token;
  refreshToken = refresh;
}

async function apiFetch(config, apiPath, options = {}) {
  const response = await fetch(`${config.apiUrl}${apiPath}`, {
    ...options,
    headers: {
      ...(options.headers || {}),
      Authorization: `Bearer ${accessToken}`,
    },
  });

  // The bridge runs unattended for days, so it must survive token expiry.
  if (response.status === 401 && refreshToken) {
    const refreshed = await fetch(`${config.apiUrl}/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (refreshed.ok) {
      const body = await refreshed.json();
      accessToken = body.accessToken;
      refreshToken = body.refreshToken;
      await saveTokens(config);
      return apiFetch(config, apiPath, options);
    }
  }

  return response;
}

async function saveTokens(config) {
  const statePath = path.join(config.dest, STATE_FILE);
  const state = await readState(config);
  state.refreshToken = refreshToken;
  await fs.writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');
}

async function readState(config) {
  try {
    return JSON.parse(await fs.readFile(path.join(config.dest, STATE_FILE), 'utf8'));
  } catch {
    return { synced: {}, refreshToken: '' };
  }
}

async function writeState(config, state) {
  await fs.mkdir(config.dest, { recursive: true });
  await fs.writeFile(path.join(config.dest, STATE_FILE), JSON.stringify(state, null, 2), 'utf8');
}

/** Rejects any archive path that would escape the destination folder. */
export function safeJoin(root, relative) {
  const resolved = path.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Refusing to write outside the destination: ${relative}`);
  }
  return resolved;
}

// ─── Skill install (RS-3) ────────────────────────────────────────────────────

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BACKUP_DIR = '.aiapp-backup';
const STAGING_DIR = '.aiapp-staging';

function isValidSkillName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 64 && SKILL_NAME.test(name);
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function pathExists(target) {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

/** Same hash the server reports, so a device can tell its copy is current. */
export function filesHash(files) {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const hash = createHash('sha256');
  hash.update(sorted.map((file) => `${file.path}\0${file.content}\0`).join(''));
  return hash.digest('hex');
}

/**
 * Copies a skill into `<skillsDir>/<name>`. The files are staged first, so a
 * path that tries to escape aborts the install before anything real changes;
 * whatever was already installed under that name is moved to the backup
 * folder rather than overwritten.
 */
export async function installSkillFolder(skillsDir, name, files) {
  if (!isValidSkillName(name)) throw new Error(`Refusing to install a skill named "${name}"`);
  const root = path.resolve(skillsDir);
  await fs.mkdir(root, { recursive: true });
  const target = safeJoin(root, name);
  const staging = safeJoin(root, path.join(STAGING_DIR, `${name}-${stamp()}`));
  await fs.rm(staging, { recursive: true, force: true });
  try {
    for (const file of files) {
      const destination = safeJoin(staging, file.path);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, file.content, 'utf8');
    }
    let backupPath = null;
    if (await pathExists(target)) {
      backupPath = safeJoin(root, path.join(BACKUP_DIR, `${name}-${stamp()}`));
      await fs.mkdir(path.dirname(backupPath), { recursive: true });
      await fs.rename(target, backupPath);
    }
    await fs.rename(staging, target);
    return { installedPath: target, backupPath };
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Removes an install and puts back the folder it replaced, if there was one. */
export async function uninstallSkillFolder(skillsDir, name, backupPath) {
  if (!isValidSkillName(name)) throw new Error(`Refusing to remove a skill named "${name}"`);
  const root = path.resolve(skillsDir);
  const target = safeJoin(root, name);
  await fs.rm(target, { recursive: true, force: true });
  if (!backupPath) return { restored: false };
  // The backup path comes from this device's own state, but check it anyway.
  const backup = path.resolve(backupPath);
  if (!backup.startsWith(path.resolve(root, BACKUP_DIR) + path.sep)) {
    throw new Error('Refusing to restore a backup from outside the backup folder');
  }
  if (!(await pathExists(backup))) return { restored: false };
  await fs.rename(backup, target);
  return { restored: true };
}

async function reportInstall(config, deviceId, name, report) {
  const response = await apiFetch(config, `/v1/skills/${encodeURIComponent(name)}/installed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, ...report }),
  });
  return response.ok;
}

/**
 * One install pass. Installs every approved skill whose content this device
 * does not have yet, and takes out (restoring the backup) every skill the user
 * undid in the app. `state` is this device's own record of what it installed;
 * the caller persists it.
 */
export async function skillInstallPass(config, state) {
  const outcome = { installed: 0, removed: 0, failed: 0 };
  if (config.skillInstallMode !== 'bridge') return { ...outcome, skipped: true };

  state.deviceId = state.deviceId || process.env.BRIDGE_DEVICE_ID || `${os.hostname().replace(/[^A-Za-z0-9._-]/g, '-')}-${randomBytes(3).toString('hex')}`;
  state.skills = state.skills || {};

  const response = await apiFetch(config, '/v1/skills');
  if (!response.ok) {
    console.error(`✗ Could not list skills (HTTP ${response.status})`);
    return outcome;
  }
  const { skills, installMode } = await response.json();
  // The server's setting wins: with SKILL_INSTALL_MODE=off nothing is
  // installed, and with `direct` the server installs itself. Removals
  // (undo) are still carried out either way.
  const serverAllowsBridge = installMode === undefined || installMode === 'bridge';

  for (const skill of skills) {
    const name = skill.name;
    if (!isValidSkillName(name)) {
      console.error(`✗ Skipping a skill with an unsafe name: ${JSON.stringify(name)}`);
      continue;
    }
    const local = state.skills[name];

    if (skill.desiredState === 'removed') {
      if (!local || local.status !== 'installed') continue;
      try {
        const result = await uninstallSkillFolder(config.claudeSkillsDir, name, local.backupPath);
        state.skills[name] = { status: 'removed', contentHash: null, backupPath: null };
        await reportInstall(config, state.deviceId, name, {
          status: 'removed',
          detail: result.restored ? 'Restored the previous version from backup' : null,
        });
        outcome.removed++;
        console.log(`  − skill ${name}${result.restored ? ' (previous version restored)' : ''}`);
      } catch (err) {
        outcome.failed++;
        console.error(`✗ Could not remove skill ${name}: ${err instanceof Error ? err.message : err}`);
      }
      continue;
    }

    // Only skills the app approved for install: text-only ones, or ones the
    // user tapped Install on with this exact SKILL.md shown.
    if (!serverAllowsBridge || !skill.installApproved || !skill.contentHash) continue;
    if (local && local.status === 'installed' && local.contentHash === skill.contentHash) continue;

    try {
      const filesResponse = await apiFetch(config, `/v1/skills/${encodeURIComponent(name)}/files`);
      if (!filesResponse.ok) throw new Error(`HTTP ${filesResponse.status} fetching files`);
      const body = await filesResponse.json();
      if (!Array.isArray(body.files) || body.files.length === 0) throw new Error('the skill has no files');
      // The approval covers the content listed a moment ago. If the skill was
      // rewritten in between, these files are not what was approved: leave it
      // for the next pass, which sees the new approval state.
      const contentHash = filesHash(body.files);
      if (contentHash !== skill.contentHash) {
        console.log(`  … skill ${name} changed since it was listed; will retry next pass`);
        continue;
      }
      const result = await installSkillFolder(config.claudeSkillsDir, name, body.files);
      state.skills[name] = { status: 'installed', contentHash, backupPath: result.backupPath };
      await reportInstall(config, state.deviceId, name, {
        status: 'installed',
        contentHash,
        installedPath: result.installedPath,
        backupPath: result.backupPath,
        detail: result.backupPath ? `Backed up the previous version to ${result.backupPath}` : null,
      });
      outcome.installed++;
      console.log(`  ↓ skill ${name} → ${result.installedPath}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      outcome.failed++;
      console.error(`✗ Could not install skill ${name}: ${message}`);
      await reportInstall(config, state.deviceId, name, { status: 'failed', detail: message.slice(0, 500) }).catch(() => false);
    }
  }
  return outcome;
}

async function syncOnce(config) {
  const state = await readState(config);
  state.synced = state.synced || {};

  const libraryResponse = await apiFetch(config, '/v1/library?limit=500');
  if (!libraryResponse.ok) {
    if (libraryResponse.status === 401) {
      console.error('✗ Not authorised. Set BRIDGE_TOKEN to a valid access token (Settings → export, or sign in).');
      return { written: 0, fatal: true };
    }
    console.error(`✗ Could not list links (HTTP ${libraryResponse.status})`);
    return { written: 0 };
  }

  const { entries } = await libraryResponse.json();
  await fs.mkdir(config.dest, { recursive: true });

  let written = 0;

  for (const entry of entries) {
    if (!entry.folderPath) continue;

    // Skip folders whose contents have not changed since the last pass.
    if (state.synced[entry.jobId] === entry.updatedAt) continue;

    const filesResponse = await apiFetch(config, `/v1/artifacts/${entry.jobId}/files`);
    if (!filesResponse.ok) continue;
    const { files } = await filesResponse.json();

    for (const file of files) {
      // Raw media is retention-limited server-side and large; the derived text
      // is what belongs on the desktop.
      if (file.startsWith('media/')) continue;

      const fileResponse = await apiFetch(
        config,
        `/v1/artifacts/${entry.jobId}/file?path=${encodeURIComponent(file)}`,
      );
      if (!fileResponse.ok) continue;

      const target = safeJoin(config.dest, path.join(entry.folderPath, file));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, Buffer.from(await fileResponse.arrayBuffer()));
      written++;
    }

    state.synced[entry.jobId] = entry.updatedAt;
    console.log(`  ↓ ${entry.folderPath}`);
  }

  // The index is rewritten every pass so it always reflects current status.
  const indexLines = [
    '# AI Enhancement App',
    '',
    'Synced by the desktop bridge. One folder per captured link.',
    '',
    `*Last synced: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC*`,
    '',
    '| Date | Platform | Title | Status | Items | Folder |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const entry of entries) {
    if (!entry.folderPath) continue;
    indexLines.push(
      `| ${entry.createdAt.slice(0, 10)} | ${entry.platform} | [${entry.title.replace(/\|/g, '\\|')}](${entry.url}) | ${
        entry.state
      } | ${entry.itemCounts.approved}/${entry.itemCounts.total} | [\`${entry.folderPath}\`](./${encodeURI(
        entry.folderPath,
      )}/) |`,
    );
  }
  await fs.writeFile(path.join(config.dest, '_index.md'), `${indexLines.join('\n')}\n`, 'utf8');

  const skills = await skillInstallPass(config, state).catch((err) => {
    console.error(`✗ Skill install pass failed: ${err instanceof Error ? err.message : err}`);
    return { installed: 0, removed: 0, failed: 1 };
  });

  await writeState(config, state);
  return { written, skills };
}

async function main() {
  const config = await loadConfig();
  const once = process.argv.includes('--once');

  if (!config.token) {
    console.error('BRIDGE_TOKEN is not set.');
    console.error('');
    console.error('Get one by signing in to the app and copying the access token from');
    console.error('localStorage under the key "aiapp.tokens", or run:');
    console.error('');
    console.error(`  curl -s -X POST ${config.apiUrl}/v1/auth/login \\`);
    console.error(`    -H 'Content-Type: application/json' \\`);
    console.error(`    -d '{"email":"you@example.com","password":"..."}'`);
    process.exit(1);
  }

  accessToken = config.token;
  const state = await readState(config);
  refreshToken = state.refreshToken || process.env.BRIDGE_REFRESH_TOKEN || '';

  console.log('AI Enhancement App — desktop bridge');
  console.log(`  server: ${config.apiUrl}`);
  console.log(`  folder: ${config.dest}`);
  console.log(
    config.skillInstallMode === 'bridge'
      ? `  skills: ${config.claudeSkillsDir}`
      : `  skills: not installed by the bridge (SKILL_INSTALL_MODE=${config.skillInstallMode})`,
  );
  console.log(once ? '  mode:   one-shot' : `  mode:   polling every ${config.pollSeconds}s`);
  console.log('');

  const run = async () => {
    try {
      const result = await syncOnce(config);
      if (result.fatal) process.exit(1);
      if (result.written > 0) console.log(`✓ Wrote ${result.written} file${result.written === 1 ? '' : 's'}`);
      if (result.skills?.installed) console.log(`✓ Installed ${result.skills.installed} skill${result.skills.installed === 1 ? '' : 's'}`);
    } catch (err) {
      console.error(`✗ Sync failed: ${err instanceof Error ? err.message : err}`);
    }
  };

  await run();
  if (once) return;

  setInterval(() => void run(), Math.max(10, config.pollSeconds) * 1000);
  process.on('SIGINT', () => {
    console.log('\nStopped.');
    process.exit(0);
  });
}

// Run only when executed directly, so the install pass can be imported and tested.
// realpath, because an npm bin is a symlink to this file.
function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
const invokedDirectly = isMainModule();
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
