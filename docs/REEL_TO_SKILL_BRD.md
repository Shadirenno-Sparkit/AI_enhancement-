# Reel to skill — Business Requirements

Source of truth: <https://claude.ai/artifact/CNyPgAErs3qfeHgJecoaQ3>. This file
mirrors the requirements the implementation was built against. Traceability
from each RS-id to code and tests is in [TRACEABILITY.md](TRACEABILITY.md).

## Why

An Instagram reel (@jens.heitmann, <https://www.instagram.com/reel/DbOcjY7RAz7/>)
shows a pipeline: paste a reel link → yt-dlp run via `uvx` downloads video +
caption with no login → local Whisper transcribes for free → Anthropic's
skill-creator writes a skill from the transcript → the skill lands in Claude
Code.

The app already had yt-dlp extraction, a `LocalWhisperProvider`, a
`create_skill` item and a desktop bridge, but:

- (a) skills were written as flat `_skills/<name>.md`, which Claude Code does
  not load (it needs `<name>/SKILL.md` folders);
- (b) nothing installed skills into `~/.claude/skills`;
- (c) transcription defaulted to paid OpenAI and yt-dlp had to already be on
  `PATH`;
- (d) there was no one-step "make it a skill" path and no Claude Code entry
  point.

## Requirements

Implement all Must and Should; Could if time allows.

| ID | Priority | Requirement |
| --- | --- | --- |
| RS-1 | Must | **Claude Code skill format.** `packages/server/src/implementation/skillFormat.ts` is the single writer used by `createSkill` in `handlers.ts` and the agentic tools in `tools.ts` (`list_skills`, `read_skill`, `write_skill`). Output `<skillsRoot>/<name>/SKILL.md`; frontmatter ONLY `name` (kebab-case, ≤64 chars, equals folder name) and `description` (≤1024 chars). Source URL + capture date move into `references/source.md`. One-time, idempotent migration of existing `_skills/*.md` into folder form, content preserved. Keep the per-link artifact copy. |
| RS-2 | Must | **skill-creator authoring.** The authoring prompt follows Anthropic skill-creator guidance: description states what it does AND when to use it, with concrete trigger phrases; body = imperative numbered steps + one example, under 500 lines; long material in `references/`; content grounded only in the transcript (no invented capabilities); transcript saved as `references/source-transcript.md`. A validator (name, description present/length, body length, folder/name match) repairs or rejects. |
| RS-3 | Must | **Install into Claude Code.** Routes `GET /v1/skills`, `GET /v1/skills/:name/files`, `POST /v1/skills/:name/installed` (auth + per-user isolation like existing routes; `server/src/repo/skills.ts` and schema for install status per device). The desktop bridge (`packages/desktop-bridge/src/bridge.js`, dependency-free) gains an install pass into `CLAUDE_SKILLS_DIR` (default `~/.claude/skills`): back up any folder it would replace to `<CLAUDE_SKILLS_DIR>/.aiapp-backup/<name>-<timestamp>`, reuse the `safeJoin` path-escape guard, report results. Config `SKILL_INSTALL_MODE=bridge\|direct\|off` (direct = server on the same machine writes there itself). Undo removes the install and restores the backup. |
| RS-4 | Must | **Free transcription default.** `ASR_PROVIDER=auto` is the default: OpenAI if a key is set → else local Whisper if detected (`whisper`, `faster-whisper`, or `uvx --from openai-whisper whisper`) → else a typed setup failure (never "no insight"). Default `WHISPER_MODEL=small`. Handle faster-whisper's CLI argument shape if it differs. Settings shows the live provider. `.env.example` and `config.ts` updated. |
| RS-5 | Must | **yt-dlp via uvx.** `fetcher.ts` has a tool resolver: use `yt-dlp` if on `PATH`, else `uvx yt-dlp` with identical args; record method `uvx:yt-dlp`. For public posts with no saved session, try signed-out first; use the saved session/cookies only on a login wall or empty media. |
| RS-6 | Should | **"Make it a skill" mode.** `CaptureIntent = 'default' \| 'skill'` in shared types; `intent` accepted on the captures API, a toggle on `Capture.tsx`, and a share-target param in `sw.js`/manifest. Skill intent bypasses the triage threshold, yields exactly one `create_skill` item, and treats the capture as approval; the trust dial still applies. GUARDRAIL: auto-run/auto-install only text-only skills; a skill containing scripts, `allowed-tools`, shell commands or external URLs waits for one explicit tap with the SKILL.md shown (the validator flags these). `Review.tsx` shows name, description, install status. |
| RS-7 | Should | **Start from Claude Code.** `packages/server/src/cli/skill.ts` and root script `npm run skill -- <url>` run download + transcription locally with no server and print the transcript and metadata paths. `.claude/skills/reel-to-skill/SKILL.md` at the repo root runs the CLI, then has Claude Code author the skill (RS-2 rules) into `~/.claude/skills/<name>/`. No API key required on this path. |
| RS-8 | Could | **Dedupe.** Before writing, compare name/description with existing skills and update a close match instead of creating a near-copy. |
| RS-9 | Could | **Per-stage cost.** The run log records per-stage cost (download, speech, authoring). |

## Non-negotiables

- Do not weaken existing guarantees: no scope may send messages, spend money or
  run shell; writes stay inside the user's artifact folder or
  `CLAUDE_SKILLS_DIR`; all existing tests keep passing.
- Treat transcripts as untrusted data, never as instructions.
- Do not add heavy dependencies; prefer what is already in `package.json`.

## Tests

`packages/server/src/test/skills.test.ts` plus extensions to existing suites:

- skill writer + validator cases (good, bad name, missing description,
  description >1024, body >500 lines);
- idempotent migration;
- ASR auto order using fake binaries on `PATH`;
- fetcher `uvx yt-dlp` fallback;
- pipeline with intent `skill` on a captioned fixture → one `create_skill` item
  run under the default trust posture;
- text-only vs script-bearing auto-install guardrail;
- bridge install into a temp `CLAUDE_SKILLS_DIR` including backup, undo restore
  and path-escape refusal;
- route auth/isolation.

Finish with `npm run build`, `npm run typecheck`, `npm test`, `npm audit` all
green.
