import path from 'node:path';
import { ARTIFACT_DIRS } from '@aiapp/shared';
import { jobFolder } from '../artifacts/fileManager.js';
import type { HandlerContext } from './handlers.js';
import { registerWrittenSkill } from './skillInstall.js';
import { SKILLS_DIR, SKILL_FILE, skillsRootFor, writeSkill, writeSkillCopy, type SkillDraft } from './skillFormat.js';

/**
 * Writes a skill on behalf of an implementation item.
 *
 * Shared by the `create_skill` handler and the agentic `write_skill` tool so
 * both produce the same folder, the same per-link copy, the same install
 * registration and the same undo steps (RS-1, RS-3).
 */
export interface PersistOutcome {
  ok: boolean;
  name: string;
  summary: string;
  actions: string[];
  artifacts: string[];
  undo: { kind: string; target: string }[];
  needsInput: string | null;
  errors: string[];
  repairs: string[];
  textOnly: boolean;
  riskReasons: string[];
}

export async function persistSkill(ctx: HandlerContext, draft: SkillDraft): Promise<PersistOutcome> {
  const skillsRoot = skillsRootFor(ctx.user.userId);
  const result = await writeSkill(draft, { skillsRoot, mode: 'repair', dedupe: true, dryRun: ctx.dryRun });

  if (!result.ok) {
    ctx.record('skill rejected', result.errors.join(' '), 'skills:write', false);
    return {
      ok: false,
      name: draft.name,
      summary: `The skill could not be written: ${result.errors.join(' ')}`,
      actions: ['Skill failed validation'],
      artifacts: [],
      undo: [],
      needsInput: null,
      errors: result.errors,
      repairs: result.repairs,
      textOnly: false,
      riskReasons: [],
    };
  }

  const relative = `${SKILLS_DIR}/${result.name}/${SKILL_FILE}`;
  const riskNote = result.skill.risk.textOnly ? 'text-only' : result.skill.risk.reasons.join(', ');

  if (ctx.dryRun) {
    ctx.record('would create skill', `${relative} (${result.skillMd.length} bytes, ${riskNote})`, 'skills:write', true);
    return {
      ok: true,
      name: result.name,
      summary: `Would create the Claude Code skill “${result.name}” (${Object.keys(result.files).length} files) in your skills folder.`,
      actions: [`Preview: create skill '${result.name}'`, ...result.repairs.map((repair) => `Would repair: ${repair}`)],
      artifacts: [],
      undo: [],
      needsInput: null,
      errors: [],
      repairs: result.repairs,
      textOnly: result.skill.risk.textOnly,
      riskReasons: result.skill.risk.reasons,
    };
  }

  // Kept on purpose: the link's own folder holds a copy of exactly what this
  // run produced, as an installable skill folder.
  const artifactsDir = path.join(jobFolder(ctx.user.userId, ctx.folderName), ARTIFACT_DIRS.artifacts);
  await writeSkillCopy(artifactsDir, result.name, result.files);
  const copy = `${ARTIFACT_DIRS.artifacts}/${result.name}/${SKILL_FILE}`;

  const registered = await registerWrittenSkill({
    userId: ctx.user.userId,
    jobId: ctx.job.jobId,
    itemId: ctx.item.itemId,
    name: result.name,
    description: result.skill.description,
    skillMdHash: result.skillMdHash,
    contentHash: result.contentHash,
    textOnly: result.skill.risk.textOnly,
    riskReasons: result.skill.risk.reasons,
  });

  ctx.record(result.replaced ? 'updated skill' : 'created skill', `${relative} (${riskNote})`, 'skills:write', true);
  for (const repair of result.repairs) ctx.record('repaired skill', repair, 'skills:write', true);
  ctx.record('skill install', registered.installNote, 'skills:write', registered.needsInput === null);

  const verb = result.replaced ? 'Updated' : 'Created';
  return {
    ok: true,
    name: result.name,
    summary: `${verb} the Claude Code skill “${result.name}” in \`${SKILLS_DIR}/${result.name}/\`. ${registered.installNote}`,
    actions: [
      `${verb} skill '${result.name}'`,
      `Filed a copy at ${copy}`,
      ...result.repairs.map((repair) => `Repaired: ${repair}`),
      registered.installNote,
    ],
    artifacts: [copy, relative],
    undo: [
      { kind: 'uninstall_skill', target: `${ctx.user.userId}::${result.name}` },
      { kind: 'restore_skill', target: `${result.dir}::${result.backupDir ?? ''}` },
    ],
    needsInput: registered.needsInput,
    errors: [],
    repairs: result.repairs,
    textOnly: result.skill.risk.textOnly,
    riskReasons: result.skill.risk.reasons,
  };
}
