import type { SkillInstall, SkillInstallStatus, SkillRecord } from '@aiapp/shared';
import { db, now, parseJson } from '../db/index.js';

/**
 * Skill install state (RS-3, RS-6).
 *
 * Every query takes the user id, the same as every other repository: the
 * routes cannot ask for another user's skill even by name.
 */

interface SkillRow {
  user_id: string;
  name: string;
  description: string;
  skill_md_hash: string | null;
  content_hash: string | null;
  text_only: number;
  risk_reasons: string;
  approved_hash: string | null;
  desired_state: string;
  job_id: string | null;
  item_id: string | null;
  created_at: string;
  updated_at: string;
}

interface InstallRow {
  user_id: string;
  name: string;
  device_id: string;
  status: string;
  content_hash: string | null;
  installed_path: string | null;
  backup_path: string | null;
  detail: string | null;
  updated_at: string;
}

function toInstall(row: InstallRow): SkillInstall {
  return {
    deviceId: row.device_id,
    status: row.status as SkillInstallStatus,
    contentHash: row.content_hash,
    installedPath: row.installed_path,
    backupPath: row.backup_path,
    detail: row.detail,
    updatedAt: row.updated_at,
  };
}

function toRecord(row: SkillRow): SkillRecord {
  const installs = (
    db().prepare('SELECT * FROM skill_installs WHERE user_id = ? AND name = ? ORDER BY device_id').all(row.user_id, row.name) as InstallRow[]
  ).map(toInstall);
  return {
    name: row.name,
    description: row.description,
    textOnly: row.text_only === 1,
    riskReasons: parseJson<string[]>(row.risk_reasons, []),
    skillMdHash: row.skill_md_hash,
    contentHash: row.content_hash,
    installApproved: Boolean(row.skill_md_hash && row.approved_hash === row.skill_md_hash),
    desiredState: row.desired_state === 'removed' ? 'removed' : 'installed',
    jobId: row.job_id,
    itemId: row.item_id,
    installs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getSkillRecord(userId: string, name: string): SkillRecord | null {
  const row = db().prepare('SELECT * FROM skills WHERE user_id = ? AND name = ?').get(userId, name) as SkillRow | undefined;
  return row ? toRecord(row) : null;
}

export function listSkillRecords(userId: string): SkillRecord[] {
  const rows = db().prepare('SELECT * FROM skills WHERE user_id = ? ORDER BY updated_at DESC').all(userId) as SkillRow[];
  return rows.map(toRecord);
}

export interface UpsertSkillInput {
  userId: string;
  name: string;
  description: string;
  skillMdHash: string;
  contentHash: string;
  textOnly: boolean;
  riskReasons: string[];
  jobId?: string | null;
  itemId?: string | null;
}

/**
 * Records a skill that was just written.
 *
 * Install approval follows the guardrail: a text-only skill is approved by
 * being written; anything else keeps an approval only if one was already given
 * for exactly this SKILL.md (see `preapproveSkill`), and otherwise waits for
 * the Install tap. Writing a skill always re-requests installation, which is
 * what clears an earlier undo.
 */
export function upsertSkill(input: UpsertSkillInput): SkillRecord {
  const existing = db()
    .prepare('SELECT approved_hash FROM skills WHERE user_id = ? AND name = ?')
    .get(input.userId, input.name) as { approved_hash: string | null } | undefined;
  const approvedHash = input.textOnly
    ? input.skillMdHash
    : existing?.approved_hash === input.skillMdHash
      ? input.skillMdHash
      : null;
  const timestamp = now();
  db()
    .prepare(
      `INSERT INTO skills (user_id, name, description, skill_md_hash, content_hash, text_only, risk_reasons,
                           approved_hash, desired_state, job_id, item_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'installed', ?, ?, ?, ?)
       ON CONFLICT (user_id, name) DO UPDATE SET
         description = excluded.description, skill_md_hash = excluded.skill_md_hash,
         content_hash = excluded.content_hash, text_only = excluded.text_only,
         risk_reasons = excluded.risk_reasons, approved_hash = excluded.approved_hash,
         desired_state = 'installed', job_id = COALESCE(excluded.job_id, skills.job_id),
         item_id = COALESCE(excluded.item_id, skills.item_id), updated_at = excluded.updated_at`,
    )
    .run(
      input.userId,
      input.name,
      input.description,
      input.skillMdHash,
      input.contentHash,
      input.textOnly ? 1 : 0,
      JSON.stringify(input.riskReasons),
      approvedHash,
      input.jobId ?? null,
      input.itemId ?? null,
      timestamp,
      timestamp,
    );
  return getSkillRecord(input.userId, input.name)!;
}

/**
 * The user approved a create_skill item while looking at its SKILL.md. That
 * approval carries over to installing — but only for that exact text, so a run
 * that re-authored the skill into something else still has to ask.
 */
export function preapproveSkill(userId: string, name: string, skillMdHash: string, refs: { jobId?: string; itemId?: string } = {}): void {
  const timestamp = now();
  db()
    .prepare(
      `INSERT INTO skills (user_id, name, approved_hash, job_id, item_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, name) DO UPDATE SET approved_hash = excluded.approved_hash, updated_at = excluded.updated_at`,
    )
    .run(userId, name, skillMdHash, refs.jobId ?? null, refs.itemId ?? null, timestamp, timestamp);
}

/** The explicit Install tap. Refused unless the hash is the SKILL.md on record. */
export function approveInstall(userId: string, name: string, skillMdHash: string): SkillRecord | null {
  const record = getSkillRecord(userId, name);
  if (!record || !record.skillMdHash || record.skillMdHash !== skillMdHash) return null;
  db()
    .prepare(`UPDATE skills SET approved_hash = ?, desired_state = 'installed', updated_at = ? WHERE user_id = ? AND name = ?`)
    .run(skillMdHash, now(), userId, name);
  return getSkillRecord(userId, name);
}

/** Undo: every device should take the install out and restore its backup. */
export function markSkillRemoved(userId: string, name: string): void {
  db().prepare(`UPDATE skills SET desired_state = 'removed', updated_at = ? WHERE user_id = ? AND name = ?`).run(now(), userId, name);
}

export interface InstallReport {
  status: SkillInstallStatus;
  contentHash?: string | null;
  installedPath?: string | null;
  backupPath?: string | null;
  detail?: string | null;
}

export function recordInstall(userId: string, name: string, deviceId: string, report: InstallReport): SkillInstall {
  const timestamp = now();
  db()
    .prepare(
      `INSERT INTO skill_installs (user_id, name, device_id, status, content_hash, installed_path, backup_path, detail, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, name, device_id) DO UPDATE SET
         status = excluded.status, content_hash = excluded.content_hash, installed_path = excluded.installed_path,
         backup_path = excluded.backup_path, detail = excluded.detail, updated_at = excluded.updated_at`,
    )
    .run(
      userId,
      name,
      deviceId,
      report.status,
      report.contentHash ?? null,
      report.installedPath ?? null,
      report.backupPath ?? null,
      report.detail ?? null,
      timestamp,
    );
  const row = db()
    .prepare('SELECT * FROM skill_installs WHERE user_id = ? AND name = ? AND device_id = ?')
    .get(userId, name, deviceId) as InstallRow;
  return toInstall(row);
}

export function getInstall(userId: string, name: string, deviceId: string): SkillInstall | null {
  const row = db()
    .prepare('SELECT * FROM skill_installs WHERE user_id = ? AND name = ? AND device_id = ?')
    .get(userId, name, deviceId) as InstallRow | undefined;
  return row ? toInstall(row) : null;
}
