import fs from 'node:fs/promises';
import path from 'node:path';
import type { SkillRecord } from '@aiapp/shared';
import { config } from '../config.js';
import { getInstall, getSkillRecord, markSkillRemoved, recordInstall, upsertSkill } from '../repo/skills.js';
import { createLogger, errorMessage } from '../util/logger.js';
import { containedPath, isValidSkillName, readSkillFiles, skillsRootFor, filesHash } from './skillFormat.js';

/**
 * Installing skills into Claude Code (RS-3).
 *
 * Claude Code reads personal skills from `~/.claude/skills/<name>/SKILL.md`.
 * Who writes there depends on SKILL_INSTALL_MODE:
 *
 *   - `bridge` (default) — the desktop bridge on the user's own machine polls
 *     `GET /v1/skills` and installs; the server never touches a home folder.
 *   - `direct` — the server runs on the user's machine, so it installs itself.
 *   - `off` — skills stay in the artifact folder.
 *
 * Both installers follow the same rules, and the bridge mirrors this file:
 * nothing is overwritten without first being moved to
 * `<skills dir>/.aiapp-backup/<name>-<timestamp>`, every path is resolved
 * inside the skills directory, and an undo removes the install and puts the
 * backup back.
 */

const log = createLogger('skill-install');

export const BACKUP_DIR = '.aiapp-backup';
const STAGING_DIR = '.aiapp-staging';
/** Device id under which a direct-mode install is recorded. */
export const SERVER_DEVICE_ID = 'server';

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Copies a skill folder into `skillsDir/<name>`, backing up whatever was there. */
export async function installSkillFolder(
  skillsDir: string,
  name: string,
  files: { path: string; content: string }[],
): Promise<{ installedPath: string; backupPath: string | null }> {
  if (!isValidSkillName(name)) throw new Error(`Refusing to install a skill named "${name}"`);
  const root = path.resolve(skillsDir);
  await fs.mkdir(root, { recursive: true });

  const target = containedPath(root, name);
  const staging = containedPath(root, path.join(STAGING_DIR, `${name}-${stamp()}`));
  await fs.rm(staging, { recursive: true, force: true });
  try {
    for (const file of files) {
      const destination = containedPath(staging, file.path);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, file.content, 'utf8');
    }

    let backupPath: string | null = null;
    if (await fs.stat(target).catch(() => null)) {
      backupPath = containedPath(root, path.join(BACKUP_DIR, `${name}-${stamp()}`));
      await fs.mkdir(path.dirname(backupPath), { recursive: true });
      await fs.rename(target, backupPath);
    }
    await fs.rename(staging, target);
    return { installedPath: target, backupPath };
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Removes an install and restores the backup it replaced, if any. */
export async function uninstallSkillFolder(
  skillsDir: string,
  name: string,
  backupPath: string | null,
): Promise<{ removed: boolean; restored: boolean }> {
  if (!isValidSkillName(name)) throw new Error(`Refusing to remove a skill named "${name}"`);
  const root = path.resolve(skillsDir);
  const target = containedPath(root, name);
  const removed = Boolean(await fs.stat(target).catch(() => null));
  await fs.rm(target, { recursive: true, force: true });

  let restored = false;
  if (backupPath) {
    // The backup path came from a record; check it is one of ours before moving it.
    const backups = path.resolve(root, BACKUP_DIR);
    const resolved = path.resolve(backupPath);
    if (!resolved.startsWith(backups + path.sep)) throw new Error('Refusing to restore a backup from outside the backup folder');
    if (await fs.stat(resolved).catch(() => null)) {
      await fs.rename(resolved, target);
      restored = true;
    }
  }
  return { removed, restored };
}

export interface RegisterOutcome {
  record: SkillRecord;
  /** One sentence for the run log about where the skill is going. */
  installNote: string;
  /** Set when the skill is waiting on the Install tap. */
  needsInput: string | null;
}

/**
 * Records a freshly written skill and installs it if the guardrail allows.
 * Never throws: a failed install is reported, and the skill stays written.
 */
export async function registerWrittenSkill(input: {
  userId: string;
  jobId?: string | null;
  itemId?: string | null;
  name: string;
  description: string;
  skillMdHash: string;
  contentHash: string;
  textOnly: boolean;
  riskReasons: string[];
}): Promise<RegisterOutcome> {
  const cfg = config();
  const record = upsertSkill(input);

  if (!record.installApproved) {
    return {
      record,
      installNote: `Not installed yet: this skill ${record.riskReasons.join(', ')}.`,
      needsInput: `This skill ${record.riskReasons.join(', ')}. Read its SKILL.md and tap Install to put it in Claude Code.`,
    };
  }

  if (cfg.skillInstallMode === 'off') {
    return { record, installNote: 'Installing into Claude Code is turned off (SKILL_INSTALL_MODE=off).', needsInput: null };
  }
  if (cfg.skillInstallMode === 'bridge') {
    return {
      record,
      installNote: 'The desktop bridge will install it into ~/.claude/skills on its next pass.',
      needsInput: null,
    };
  }

  const installed = await installDirect(input.userId, input.name);
  return { record: getSkillRecord(input.userId, input.name) ?? record, installNote: installed, needsInput: null };
}

/** SKILL_INSTALL_MODE=direct: the server writes into CLAUDE_SKILLS_DIR itself. */
export async function installDirect(userId: string, name: string): Promise<string> {
  const cfg = config();
  const files = await readSkillFiles(skillsRootFor(userId), name);
  if (!files || files.length === 0) return `Could not install “${name}”: its files are missing.`;
  try {
    const result = await installSkillFolder(cfg.claudeSkillsDir, name, files);
    recordInstall(userId, name, SERVER_DEVICE_ID, {
      status: 'installed',
      contentHash: filesHash(files),
      installedPath: result.installedPath,
      backupPath: result.backupPath,
      detail: result.backupPath ? `Backed up the previous version to ${result.backupPath}` : null,
    });
    return result.backupPath
      ? `Installed into ${result.installedPath} (previous version backed up to ${result.backupPath}).`
      : `Installed into ${result.installedPath}.`;
  } catch (err) {
    const message = errorMessage(err);
    log.error('direct skill install failed', { name, error: message });
    recordInstall(userId, name, SERVER_DEVICE_ID, { status: 'failed', detail: message });
    return `Could not install “${name}” into Claude Code: ${message}`;
  }
}

/**
 * Undo for an installed skill. Marks it removed so every bridge takes it out
 * on its next pass; in direct mode the server does it now.
 */
export async function requestUninstall(userId: string, name: string): Promise<string | null> {
  if (!getSkillRecord(userId, name)) return null;
  markSkillRemoved(userId, name);
  if (config().skillInstallMode !== 'direct') return 'Asked the desktop bridge to remove it from Claude Code';

  const install = getInstall(userId, name, SERVER_DEVICE_ID);
  if (!install || install.status !== 'installed') return null;
  try {
    const result = await uninstallSkillFolder(config().claudeSkillsDir, name, install.backupPath);
    recordInstall(userId, name, SERVER_DEVICE_ID, {
      status: 'removed',
      detail: result.restored ? 'Restored the previous version from backup' : null,
    });
    return result.restored ? 'Removed it from Claude Code and restored the previous version' : 'Removed it from Claude Code';
  } catch (err) {
    log.error('direct skill uninstall failed', { name, error: errorMessage(err) });
    return null;
  }
}
