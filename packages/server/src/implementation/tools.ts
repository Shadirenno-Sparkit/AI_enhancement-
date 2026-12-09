import type { PermissionScope } from '@aiapp/shared';
import type { LlmTool } from '../providers/llm.js';
import type { HandlerContext } from './handlers.js';
import { SKILL_CREATOR_RULES, toDraft, transcriptForJob } from './skillAuthoring.js';
import { listSkills, readSkillMd, skillsRootFor } from './skillFormat.js';
import { persistSkill } from './skillPersist.js';

/**
 * Toolsets for agentic implementation (spec §4.6).
 *
 * The deterministic handlers each perform one fixed write. These give the model
 * a small set of verbs instead, so it can look before it writes — check whether
 * a skill already exists, read it, and update rather than clobber. That is the
 * difference between "generate a file" and "carry out the instruction".
 *
 * Two invariants hold no matter what the model asks for:
 *
 *   - **Every tool declares the scope it needs and calls `sandbox.require`
 *     first.** An item can only ever reach the permissions its *type* implies,
 *     recomputed server-side, so a model that invents a tool call it wasn't
 *     granted is stopped by the same gate that guards the handlers.
 *   - **Every path is resolved under the user's artifact root.** A `name` the
 *     model chose is sanitised before it touches the filesystem.
 */

/** What a scoped tool reports back, beyond the text the model reads. */
export interface ScopedToolOutcome {
  content: string;
  isError?: boolean;
  /** Paths written, surfaced in the run log and the Files section. */
  artifacts?: string[];
  /** How to reverse this call, so an agentic run stays undoable (BR-I6). */
  undo?: {
    kind: 'delete_file' | 'remove_line' | 'remove_section' | 'delete_schedule' | 'restore_skill' | 'uninstall_skill';
    target: string;
  }[];
}

/** A tool plus the scope it consumes, so the engine can gate before running. */
export interface ScopedTool extends LlmTool {
  scopes: PermissionScope[];
  run(input: Record<string, unknown>): Promise<ScopedToolOutcome>;
}

/**
 * Tools for a `create_skill` item.
 *
 * `list_skills` and `read_skill` are deliberately included: the most common way
 * an automated setup goes wrong is silently overwriting something the user
 * already relies on, and the model can only avoid that if it can look. All
 * three go through skillFormat.ts, the single skill writer (RS-1).
 */
export function createSkillTools(ctx: HandlerContext): ScopedTool[] {
  const skillsRoot = skillsRootFor(ctx.user.userId);
  return [
    {
      name: 'list_skills',
      description:
        'List the skills already installed for this user, with their descriptions. Call this first, before ' +
        'writing anything, so you can tell whether this post is asking for something that already exists.',
      scopes: ['skills:write'],
      inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      async run() {
        const skills = await listSkills(skillsRoot);
        return {
          content: skills.length
            ? skills.map((skill) => `${skill.name} — ${skill.description}`).join('\n')
            : '(no skills installed yet)',
        };
      },
    },
    {
      name: 'read_skill',
      description:
        'Read an existing skill\'s SKILL.md by name. Call this when list_skills shows something related, so you ' +
        'can extend or correct it rather than creating a near-duplicate.',
      scopes: ['skills:write'],
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string', description: 'The skill\'s kebab-case name (its folder name).' } },
        required: ['name'],
        additionalProperties: false,
      },
      async run(input) {
        const name = String(input['name'] ?? '').trim().replace(/\.md$/, '');
        if (!name) return { content: 'A skill name is required.', isError: true };
        const body = await readSkillMd(skillsRoot, name);
        return body === null
          ? { content: `No skill named "${name}" exists yet.`, isError: true }
          : { content: body };
      },
    },
    {
      name: 'write_skill',
      description:
        'Create or replace a Claude Code skill (written as <name>/SKILL.md). Follow these rules exactly:\n' +
        SKILL_CREATOR_RULES,
      scopes: ['skills:write', 'artifacts:write'],
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'kebab-case skill name, at most 64 characters.' },
          description: {
            type: 'string',
            description: 'What the skill does AND when to use it, with trigger phrases. At most 1024 characters.',
          },
          body: { type: 'string', description: 'SKILL.md body in markdown, without frontmatter, under 500 lines.' },
          references: {
            type: 'object',
            description: 'Optional long material, as { "file.md": "markdown" }, saved under references/.',
            additionalProperties: { type: 'string' },
          },
        },
        required: ['name', 'description', 'body'],
        additionalProperties: false,
      },
      async run(input) {
        const rawName = String(input['name'] ?? '').trim();
        const description = String(input['description'] ?? '').trim();
        const body = String(input['body'] ?? '').trim();
        if (!rawName || !body) return { content: 'Both name and body are required.', isError: true };

        const references: Record<string, string> = {};
        const raw = input['references'];
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
            if (typeof value === 'string') references[key] = value;
          }
        }

        const outcome = await persistSkill(
          ctx,
          toDraft(
            { name: rawName, description, body, references },
            {
              url: ctx.job.url,
              capturedAt: ctx.job.createdAt,
              title: ctx.job.title,
              transcript: transcriptForJob(ctx.job.jobId),
            },
          ),
        );
        if (!outcome.ok) return { content: outcome.summary, isError: true };
        if (ctx.dryRun) return { content: `Preview only — ${outcome.summary} Nothing changed.` };
        const repaired = outcome.repairs.length ? ` Repairs: ${outcome.repairs.join(' ')}` : '';
        return {
          content: `${outcome.summary}${repaired}`,
          artifacts: outcome.artifacts,
          undo: outcome.undo as ScopedToolOutcome['undo'],
        };
      },
    },
  ];
}

/** The toolsets available per item type. Types absent here use the deterministic handler. */
export const AGENTIC_TOOLSETS: Partial<Record<HandlerContext['item']['type'], (ctx: HandlerContext) => ScopedTool[]>> = {
  create_skill: createSkillTools,
};
