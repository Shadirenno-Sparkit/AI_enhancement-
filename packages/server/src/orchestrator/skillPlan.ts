import type { InsightSource, Job, User } from '@aiapp/shared';
import { ITEM_TYPE_RISK, ITEM_TYPE_SCOPES } from '@aiapp/shared';
import { renameJobFolder, writeSpec, writeSummary } from '../artifacts/fileManager.js';
import { authorSkill, previewSkillFromParameters, transcriptForJob } from '../implementation/skillAuthoring.js';
import { notifySpecReady } from '../notifications/notify.js';
import { enqueue } from '../queue/queue.js';
import { audit } from '../repo/audit.js';
import { addJobCost, addStageCost, getJobUnscoped, updateJob } from '../repo/jobs.js';
import { createRun } from '../repo/runs.js';
import { preapproveSkill } from '../repo/skills.js';
import { createSpec, recordDecision } from '../repo/specs.js';
import { recordUsage } from '../repo/users.js';
import { createLogger } from '../util/logger.js';
import { rebuildIndex } from './index-writer.js';

const log = createLogger('skill-plan');

/**
 * The one-tap "make it a skill" plan (RS-6).
 *
 * Replaces the analyzer for a capture made with intent `skill`: the transcript
 * is authored straight into one skill under the skill-creator rules, the spec
 * holds exactly one `create_skill` item, and — because the capture itself was
 * the request — that item is approved on the user's behalf.
 *
 * Two things are deliberately not bypassed:
 *   - the trust dial: the run goes through `evaluateAutonomy` like any other,
 *     so under "Ask me every time" it is still held for a confirmation;
 *   - the guardrail: only a text-only skill is approved automatically. One
 *     with code, shell, allowed-tools or external links is left for the user
 *     to approve on the review screen, with its SKILL.md shown.
 */
export async function planSkillJob(job: Job, user: User, source: InsightSource): Promise<void> {
  const jobId = job.jobId;
  updateJob(jobId, { state: 'ANALYZED', statusMessage: 'Writing a Claude Code skill from this post…' });

  const transcript = transcriptForJob(jobId) ?? source.segments.map((segment) => segment.text).join('\n');
  const started = Date.now();
  const authored = await authorSkill({ transcript, title: job.title, url: job.url });

  addJobCost(jobId, { modelTokens: authored.usage.modelTokens, usd: authored.usage.usd });
  recordUsage(user.userId, { modelTokens: authored.usage.modelTokens, usd: authored.usage.usd, jobs: 1 });
  addStageCost(jobId, 'authoring', {
    usd: authored.usage.usd,
    modelTokens: authored.usage.modelTokens,
    ms: Date.now() - started,
    method: authored.engine === 'model' ? 'skill-creator (model)' : 'skill-creator (offline)',
  });

  const parameters: Record<string, unknown> = {
    name: authored.skill.name,
    description: authored.skill.description,
    body: authored.skill.body,
    references: authored.skill.references,
    // Written by the deterministic handler exactly as previewed, never re-authored.
    authored: true,
    intent: 'skill',
  };
  const preview = previewSkillFromParameters(parameters, authored.skill.name);
  if (!preview) {
    const message = 'The skill could not be written from this post. This is a product failure; retry the analysis.';
    updateJob(jobId, { state: 'FAILED', statusMessage: message, failureCode: 'analysis_failed', requiredAction: { kind: 'retry', message } });
    audit({ userId: user.userId, jobId, event: 'job.skill_authoring_failed', detail: authored.engine });
    await rebuildIndex(user.userId);
    return;
  }

  const folderName = await renameJobFolder(user.userId, job.folderName!, job.createdAt, job.platform, authored.skill.title);
  updateJob(jobId, { title: authored.skill.title, folderName, domains: ['ai_workflow'] });

  const guardrail = preview.textOnly
    ? 'It is text-only, so it was approved with your capture.'
    : `It ${preview.riskReasons.join(', ')}, so it waits for you to read it and approve it.`;

  const spec = createSpec({
    jobId,
    userId: user.userId,
    title: authored.skill.title,
    summaryPlainEnglish: authored.skill.summary,
    technicalSpec: [
      `# ${authored.skill.title}`,
      '',
      `One Claude Code skill, \`${preview.name}\`, written from this post (${authored.engine === 'model' ? 'model' : 'offline'} authoring).`,
      '',
      guardrail,
      '',
      '## SKILL.md',
      '',
      '````markdown',
      preview.skillMd.trimEnd(),
      '````',
    ].join('\n'),
    noActionableItems: false,
    domains: ['ai_workflow'],
    pathways: [],
    proposedFacts: [],
    items: [
      {
        title: `Create the skill “${preview.name}”`,
        type: 'create_skill',
        why: preview.description,
        proposedMethod: `Write ${preview.name}/SKILL.md (plus references/) and install it into Claude Code's skills folder.`,
        prerequisites: [],
        missingPrerequisites: [],
        effort: 'low',
        impact: 'medium',
        riskTier: ITEM_TYPE_RISK.create_skill,
        scopes: ITEM_TYPE_SCOPES.create_skill,
        requiresBrowser: false,
        parameters,
        sourceSegments: source.segments.slice(0, 40).map((segment) => segment.order),
        duplicateOfItemId: null,
        domain: 'ai_workflow',
        personalizedOn: [],
      },
    ],
  });

  const current = getJobUnscoped(jobId)!;
  await writeSummary(user.userId, folderName, current, spec);
  await writeSpec(user.userId, folderName, spec);
  const item = spec.items[0]!;

  if (!preview.textOnly) {
    updateJob(jobId, {
      state: 'SPEC_READY',
      statusMessage: `Skill “${preview.name}” is ready to review: it ${preview.riskReasons.join(', ')}.`,
      failureCode: null,
      requiredAction: null,
    });
    audit({ userId: user.userId, jobId, itemId: item.itemId, event: 'skill.held_for_review', detail: preview.riskReasons.join(', ') });
    await rebuildIndex(user.userId);
    await notifySpecReady({ user, job: getJobUnscoped(jobId)!, itemCount: 1, noContent: false, specId: spec.specId });
    return;
  }

  // The capture is the approval. Recorded as a decision like any other, so the
  // decision log, the plan file and the audit trail all show it.
  recordDecision({ specId: spec.specId, itemId: item.itemId, userId: user.userId, decision: 'approve', edits: null });
  preapproveSkill(user.userId, preview.name, preview.skillMdHash, { jobId, itemId: item.itemId });
  audit({ userId: user.userId, jobId, itemId: item.itemId, event: 'decision.approve', detail: 'approved by a "make it a skill" capture' });

  const run = createRun({ specId: spec.specId, jobId, userId: user.userId, dryRun: user.preferences.dryRunFirst });
  updateJob(jobId, { state: 'IMPLEMENTING', statusMessage: `Creating the skill “${preview.name}”…`, failureCode: null, requiredAction: null });
  enqueue({ jobId, kind: 'implement', payload: { runId: run.runId } });
  await rebuildIndex(user.userId);
  log.info('skill capture planned and approved', { jobId, skill: preview.name, engine: authored.engine });
}
