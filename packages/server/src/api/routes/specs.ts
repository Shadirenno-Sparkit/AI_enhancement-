import { Router } from 'express';
import { z } from 'zod';
import type { DecisionResponse, SpecItem } from '@aiapp/shared';
import { config } from '../../config.js';
import { previewSkillFromParameters } from '../../implementation/skillAuthoring.js';
import { listSkillRecords, preapproveSkill } from '../../repo/skills.js';
import { DECISION_CHOICES } from '@aiapp/shared';
import { writeDecisions, writePlan } from '../../artifacts/fileManager.js';
import { evaluateAutonomy } from '../../implementation/guardrails.js';
import { revertItem } from '../../implementation/engine.js';
import { rebuildIndex } from '../../orchestrator/index-writer.js';
import { enqueue } from '../../queue/queue.js';
import { audit } from '../../repo/audit.js';
import { getInsightSourceByJob } from '../../repo/insights.js';
import { getJob, updateJob } from '../../repo/jobs.js';
import { createRun, getRun, latestRunForSpec } from '../../repo/runs.js';
import {
  decisionStatsByType,
  getSpec,
  listDecisions,
  recordDecision,
} from '../../repo/specs.js';
import { badRequest, notFound } from '../../util/errors.js';
import { asyncHandler, currentUser, rateLimit, requireAuth } from '../middleware.js';

export const specsRouter = Router();
specsRouter.use(requireAuth);

/**
 * GET /v1/specs/{specId} — everything the review UI needs in one call:
 * the summary, each item with its current decision, the extraction provenance
 * behind it, and the latest run.
 */
specsRouter.get(
  '/:specId',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const spec = getSpec(String(req.params['specId']), user.userId);
    if (!spec) throw notFound('No such spec.');

    const job = getJob(spec.jobId, user.userId);
    const decisions = listDecisions(spec.specId);
    const decided = new Map(decisions.map((d) => [d.itemId, d]));
    const source = getInsightSourceByJob(spec.jobId);
    const run = latestRunForSpec(spec.specId);

    // Preference signal: categories this user consistently approves are worth
    // surfacing, which is what the decision log is for (BR-R4, O6).
    const stats = decisionStatsByType(user.userId);

    res.json({
      spec: {
        ...spec,
        items: spec.items.map((item) => ({
          ...item,
          decision: decided.get(item.itemId)?.decision ?? null,
          edits: decided.get(item.itemId)?.edits ?? null,
          // Everything the item was drawn from, so the user can check the claim.
          sourceExcerpts: (item.sourceSegments ?? [])
            .map((order) => source?.segments.find((segment) => segment.order === order))
            .filter((segment): segment is NonNullable<typeof segment> => Boolean(segment))
            .map((segment) => ({
              order: segment.order,
              text: segment.text,
              provenance: segment.provenance,
              confidence: segment.confidence,
            })),
          autonomy: evaluateAutonomy(user, item, false),
          affinity: stats[item.type] ?? null,
          skill: item.type === 'create_skill' ? skillInfo(user.userId, item) : null,
        })),
      },
      job,
      extraction: source
        ? {
            overallConfidence: source.overallConfidence,
            lowConfidence: source.lowConfidence,
            methodsUsed: source.methodsUsed,
            language: source.language,
            durationSec: source.durationSec,
            segmentCount: source.segments.length,
          }
        : null,
      run,
    });
  }),
);

const decisionSchema = z
  .object({
    items: z
      .array(
        z.object({
          itemId: z.string().min(1),
          decision: z.enum(DECISION_CHOICES),
          edits: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .max(100)
      .optional(),
    /** "Pick this route": approve everything on one pathway, forgo the rest. */
    pathwayId: z.string().min(1).optional(),
    dryRun: z.boolean().optional(),
  })
  .refine((body) => (body.items && body.items.length > 0) || body.pathwayId, {
    message: 'Choose a route, or decide on at least one item.',
  });

/**
 * POST /v1/specs/{specId}/decisions — the human gate (spec §9).
 *
 * Records every choice, then queues a run for the approved items. Items the
 * trust dial holds back are reported so the UI can ask for the extra
 * confirmation rather than silently doing nothing.
 */
/**
 * POST /v1/specs/{specId}/confirm — the "yes, really" the trust dial asks for.
 *
 * Approving an item is the first gate; for a sensitive item the dial holds it
 * and reports it in `awaitingConfirmation`. Without this route the only way to
 * release it would be to loosen the posture globally, which is exactly the
 * wrong trade: the user would widen autonomy for everything in order to permit
 * one thing. Confirmation here is scoped to these items on this run.
 */
specsRouter.post(
  '/:specId/confirm',
  rateLimit({ capacity: 30, refillPerSecond: 1, key: 'confirm' }),
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const spec = getSpec(String(req.params['specId']), user.userId);
    if (!spec) throw notFound('No such spec.');

    const parsed = z
      .object({ itemIds: z.array(z.string().min(1)).min(1).max(100) })
      .safeParse(req.body);
    if (!parsed.success) throw badRequest('Name the items to confirm.', parsed.error.flatten().fieldErrors);

    const known = new Map(spec.items.map((item) => [item.itemId, item]));
    const unknown = parsed.data.itemIds.filter((itemId) => !known.has(itemId));
    if (unknown.length > 0) throw badRequest(`Unknown item${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}`);

    // Only an item the user already approved may be confirmed. Confirmation
    // releases the trust gate; it is not a second way to approve something.
    const decisions = listDecisions(spec.specId);
    const approved = new Set(decisions.filter((d) => d.decision === 'approve').map((d) => d.itemId));
    const notApproved = parsed.data.itemIds.filter((itemId) => !approved.has(itemId));
    if (notApproved.length > 0) {
      throw badRequest('Approve an item before confirming it.', { itemIds: notApproved });
    }

    const run = createRun({
      specId: spec.specId,
      jobId: spec.jobId,
      userId: user.userId,
      dryRun: false,
      confirmedItemIds: parsed.data.itemIds,
    });
    enqueue({ jobId: spec.jobId, kind: 'implement', payload: { runId: run.runId } });

    for (const itemId of parsed.data.itemIds) {
      audit({
        userId: user.userId,
        jobId: spec.jobId,
        itemId,
        runId: run.runId,
        event: 'decision.confirmed',
        detail: known.get(itemId)?.title ?? '',
      });
    }

    res.status(202).json({ runId: run.runId, confirmed: parsed.data.itemIds.length });
  }),
);

specsRouter.post(
  '/:specId/decisions',
  rateLimit({ capacity: 30, refillPerSecond: 1, key: 'decisions' }),
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const spec = getSpec(String(req.params['specId']), user.userId);
    if (!spec) throw notFound('No such spec.');

    const parsed = decisionSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Check your selections.', parsed.error.flatten().fieldErrors);

    const known = new Map(spec.items.map((item) => [item.itemId, item]));

    // Picking a route expands to a decision on every item in the spec: approve
    // the ones on that route, forgo the rest. Explicit per-item entries are
    // applied afterwards so a user can pick a route and still amend one item.
    const entries = new Map<string, { itemId: string; decision: (typeof DECISION_CHOICES)[number]; edits?: Record<string, unknown> }>();

    if (parsed.data.pathwayId) {
      const pathway = spec.pathways.find((candidate) => candidate.pathwayId === parsed.data.pathwayId);
      if (!pathway) throw notFound('No such route on this plan.');
      const onRoute = new Set(pathway.itemIds);
      for (const item of spec.items) {
        entries.set(item.itemId, {
          itemId: item.itemId,
          decision: onRoute.has(item.itemId) ? 'approve' : 'forgo',
        });
      }
      audit({
        userId: user.userId,
        jobId: spec.jobId,
        event: 'decision.pathway',
        detail: `${pathway.label} (${pathway.itemIds.length} items)`,
      });
    }

    for (const entry of parsed.data.items ?? []) {
      if (!known.has(entry.itemId)) {
        throw badRequest(`Unknown item: ${entry.itemId}`);
      }
      entries.set(entry.itemId, entry);
    }

    const chosen = [...entries.values()];
    for (const entry of chosen) {
      recordDecision({
        specId: spec.specId,
        itemId: entry.itemId,
        userId: user.userId,
        decision: entry.decision,
        edits: entry.edits ?? null,
      });
      audit({
        userId: user.userId,
        jobId: spec.jobId,
        itemId: entry.itemId,
        event: `decision.${entry.decision}`,
        detail: known.get(entry.itemId)?.title ?? '',
      });
    }

    // Approving a create_skill item with its SKILL.md on screen is also the
    // approval to install exactly that SKILL.md (RS-6). Bound to its hash, so a
    // run that ends up writing something different has to ask again.
    for (const entry of chosen) {
      const item = known.get(entry.itemId)!;
      if (entry.decision !== 'approve' || item.type !== 'create_skill') continue;
      const preview = previewSkillFromParameters({ ...item.parameters, ...(entry.edits ?? {}) }, item.title);
      if (preview) preapproveSkill(user.userId, preview.name, preview.skillMdHash, { jobId: spec.jobId, itemId: item.itemId });
    }

    const decisions = listDecisions(spec.specId);
    await writeDecisions(user.userId, jobFolderName(spec.jobId, user.userId), spec, decisions).catch(() => undefined);
    await writePlan(user.userId, jobFolderName(spec.jobId, user.userId), spec, decisions).catch(() => undefined);

    const approvedItems = chosen
      .filter((entry) => entry.decision === 'approve')
      .map((entry) => known.get(entry.itemId)!);

    const awaitingConfirmation = approvedItems
      .filter((item) => !evaluateAutonomy(user, item, parsed.data.dryRun ?? false).autoImplement)
      .map((item) => item.itemId);

    let runId: string | null = null;
    if (approvedItems.length > 0) {
      const run = createRun({
        specId: spec.specId,
        jobId: spec.jobId,
        userId: user.userId,
        dryRun: parsed.data.dryRun ?? user.preferences.dryRunFirst,
      });
      runId = run.runId;
      updateJob(spec.jobId, { state: 'IMPLEMENTING', statusMessage: 'Queued for implementation…' });
      enqueue({ jobId: spec.jobId, kind: 'implement', payload: { runId } });
    } else {
      updateJob(spec.jobId, {
        state: 'NO_ACTION',
        statusMessage: 'You skipped everything from this link.',
      });
    }

    await rebuildIndex(user.userId);

    const body: DecisionResponse = {
      runId,
      awaitingConfirmation,
      dryRun: parsed.data.dryRun ?? user.preferences.dryRunFirst,
    };
    res.status(202).json(body);
  }),
);

/**
 * What the review screen needs for a skill item: the SKILL.md that will be
 * written (when already authored), its safety class, and — once the run has
 * written it — the install record with per-device status.
 */
function skillInfo(userId: string, item: SpecItem) {
  const preview = previewSkillFromParameters(item.parameters, item.title);
  const records = listSkillRecords(userId);
  const record =
    records.find((candidate) => candidate.itemId === item.itemId && candidate.contentHash) ??
    (preview ? records.find((candidate) => candidate.name === preview.name && candidate.contentHash) : undefined) ??
    null;
  return { preview, record, installMode: config().skillInstallMode };
}

function jobFolderName(jobId: string, userId: string): string {
  return getJob(jobId, userId)?.folderName ?? '';
}

specsRouter.post(
  '/:specId/revert/:itemId',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const spec = getSpec(String(req.params['specId']), user.userId);
    if (!spec) throw notFound('No such spec.');

    const run = latestRunForSpec(spec.specId);
    if (!run) throw notFound('This spec has not been run yet.');

    const result = await revertItem(run.runId, String(req.params['itemId']));
    if (!result.ok) throw badRequest('That item cannot be reverted automatically.');

    res.json({ reverted: true, steps: result.steps });
  }),
);

export const runsRouter = Router();
runsRouter.use(requireAuth);

/** GET /v1/runs/{runId} — per-item status plus the full action trail. */
runsRouter.get(
  '/:runId',
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const run = getRun(String(req.params['runId']), user.userId);
    if (!run) throw notFound('No such run.');
    res.json({ run });
  }),
);
