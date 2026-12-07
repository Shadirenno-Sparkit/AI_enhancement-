import { Router } from 'express';
import { z } from 'zod';
import type { SkillFilesResponse } from '@aiapp/shared';
import { SKILL_INSTALL_STATUSES } from '@aiapp/shared';
import { config } from '../../config.js';
import { installDirect } from '../../implementation/skillInstall.js';
import {
  SKILL_FILE,
  classifySkillRisk,
  filesHash,
  isValidSkillName,
  listSkills,
  parseFrontmatter,
  readSkillFiles,
  skillsRootFor,
} from '../../implementation/skillFormat.js';
import { audit } from '../../repo/audit.js';
import { approveInstall, getSkillRecord, listSkillRecords, recordInstall, upsertSkill } from '../../repo/skills.js';
import { badRequest, HttpError, notFound } from '../../util/errors.js';
import { sha256 } from '../../util/ids.js';
import { asyncHandler, currentUser, rateLimit, requireAuth } from '../middleware.js';

/**
 * Skills API (RS-3).
 *
 * What the desktop bridge (and the review screen) use to get skills into
 * Claude Code. Behind `requireAuth` like every user route, and every lookup is
 * by the authenticated user's id — a skill name alone never reaches another
 * user's folder or install records.
 */
export const skillsRouter = Router();
skillsRouter.use(requireAuth);

function skillName(raw: unknown): string {
  const name = String(raw ?? '');
  if (!isValidSkillName(name)) throw badRequest('Skill names are lowercase kebab-case, at most 64 characters.');
  return name;
}

/**
 * Brings skills that exist on disk but have no record — ones written before
 * this release and just migrated into folders — under the same install rules:
 * text-only ones are approved, anything else waits for the Install tap.
 */
async function adoptDiskSkills(userId: string): Promise<void> {
  const root = skillsRootFor(userId);
  const known = new Set(listSkillRecords(userId).map((record) => record.name));
  for (const skill of await listSkills(root)) {
    if (known.has(skill.name)) continue;
    const files = await readSkillFiles(root, skill.name);
    const skillMd = files?.find((file) => file.path === SKILL_FILE)?.content;
    if (!files || !skillMd) continue;
    const references = Object.fromEntries(files.filter((file) => file.path !== SKILL_FILE).map((file) => [file.path, file.content]));
    const { frontmatter, body } = parseFrontmatter(skillMd);
    const extraFrontmatter = Object.fromEntries(
      Object.entries(frontmatter).filter(([key]) => key !== 'name' && key !== 'description'),
    );
    const risk = classifySkillRisk({ body, references, extraFrontmatter });
    upsertSkill({
      userId,
      name: skill.name,
      description: skill.description,
      skillMdHash: sha256(skillMd),
      contentHash: filesHash(files),
      textOnly: risk.textOnly,
      riskReasons: risk.reasons,
    });
  }
}

/** GET /v1/skills — every skill with its safety class and per-device install state. */
skillsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    await adoptDiskSkills(user.userId);
    res.json({ installMode: config().skillInstallMode, skills: listSkillRecords(user.userId) });
  }),
);

/** GET /v1/skills/:name — one skill plus its SKILL.md, for the review screen. */
skillsRouter.get(
  '/:name',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const name = skillName(req.params['name']);
    const record = getSkillRecord(user.userId, name);
    if (!record) throw notFound('No such skill.');
    const files = await readSkillFiles(skillsRootFor(user.userId), name);
    res.json({ skill: record, skillMd: files?.find((file) => file.path === SKILL_FILE)?.content ?? null });
  }),
);

/** GET /v1/skills/:name/files — every file in the skill folder, for a device to install. */
skillsRouter.get(
  '/:name/files',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const name = skillName(req.params['name']);
    if (!getSkillRecord(user.userId, name)) throw notFound('No such skill.');
    const files = await readSkillFiles(skillsRootFor(user.userId), name);
    if (!files || files.length === 0) throw notFound('This skill has no files.');
    const body: SkillFilesResponse = { name, contentHash: filesHash(files), files };
    res.json(body);
  }),
);

const installedSchema = z.object({
  deviceId: z.string().min(1).max(120).regex(/^[A-Za-z0-9._:-]+$/),
  status: z.enum(SKILL_INSTALL_STATUSES),
  contentHash: z.string().max(128).nullish(),
  installedPath: z.string().max(4096).nullish(),
  backupPath: z.string().max(4096).nullish(),
  detail: z.string().max(2000).nullish(),
});

/** POST /v1/skills/:name/installed — a device reports what it did. */
skillsRouter.post(
  '/:name/installed',
  rateLimit({ capacity: 120, refillPerSecond: 2, key: 'skill-installed' }),
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const name = skillName(req.params['name']);
    if (!getSkillRecord(user.userId, name)) throw notFound('No such skill.');
    const parsed = installedSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Check the install report.', parsed.error.flatten().fieldErrors);

    const install = recordInstall(user.userId, name, parsed.data.deviceId, parsed.data);
    audit({
      userId: user.userId,
      event: `skill.${parsed.data.status}`,
      detail: `${name} on ${parsed.data.deviceId}${parsed.data.detail ? ` — ${parsed.data.detail}` : ''}`.slice(0, 500),
    });
    res.json({ install });
  }),
);

/**
 * POST /v1/skills/:name/approve-install — the one explicit tap (RS-6).
 *
 * Required for any skill that is not text-only. The client sends the hash of
 * the SKILL.md it displayed; if the skill has changed since, the approval is
 * refused, so a tap can never approve text the user did not see.
 */
skillsRouter.post(
  '/:name/approve-install',
  rateLimit({ capacity: 30, refillPerSecond: 1, key: 'skill-approve' }),
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const name = skillName(req.params['name']);
    const parsed = z.object({ skillMdHash: z.string().min(1).max(128) }).safeParse(req.body);
    if (!parsed.success) throw badRequest('Send the hash of the SKILL.md you approved.');
    if (!getSkillRecord(user.userId, name)) throw notFound('No such skill.');

    const record = approveInstall(user.userId, name, parsed.data.skillMdHash);
    if (!record) {
      throw new HttpError(409, 'skill_changed', 'This skill changed since you looked at it. Review the new SKILL.md and try again.');
    }
    audit({ userId: user.userId, event: 'skill.install_approved', detail: name });

    let note = 'The desktop bridge will install it on its next pass.';
    if (config().skillInstallMode === 'direct') note = await installDirect(user.userId, name);
    if (config().skillInstallMode === 'off') note = 'Installing into Claude Code is turned off on this server.';
    res.json({ skill: getSkillRecord(user.userId, name), note });
  }),
);
