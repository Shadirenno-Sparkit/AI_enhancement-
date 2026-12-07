# AI Enhancement App — current handoff

Updated 2026-12-07.

## Product direction

Paste or share any post, video, audio clip, image or web page that seems worth
learning from. The product must retrieve the content, understand the useful
idea, compare it with the user's actual life/work context, and produce a
concrete implementation or learning experiment. Retrieval failure is a product
failure or authentication requirement—never “no insight found.”

## Repository state

- Branch: `main`
- Remote: `https://github.com/Shadirenno-Sparkit/AI_enhancement-.git`
- Monorepo: shared types, Express/SQLite server, React/Vite PWA and desktop bridge
- Required Node version: 20.11+
- Development server now uses `tsx`, so `npm run dev` works on current Node.

Validation commands:

```bash
npm install
npm run build
npm run typecheck
npm test
npm audit
```

Current baseline: 157 tests pass (131 existing + 26 reel-to-skill); build and
typecheck pass; `npm audit` reports zero known vulnerabilities.

## Current integrated product

- Retrieval with zero usable segments now ends in `NEEDS_INPUT` (authentication)
  or `FAILED` (extraction/configuration), with `failureCode` and `requiredAction`.
  It no longer ends in `NO_ACTION`.
- Terminal jobs are explicitly reset before rerun; previously a state guard
  silently prevented retries from leaving `FAILED` or `NEEDS_INPUT`.
- Successfully retrieved content always yields an item. Direct advice becomes
  an implementation item; non-instructional content becomes a grounded
  application note and labelled small experiment.
- Universal capture accepts links, typed notes, voice memos and photos.
- A confirmed life-context graph personalizes every analysis; inferred facts
  remain pending until the user accepts them on the **You** screen.
- Analysis can offer multiple pathways with an explicit recommended route,
  including bounded life-domain actions such as habits, learning plans,
  research, purchase preparation and message drafts.
- A cheap triage pass classifies relevance and domains. The utility-first
  default still plans every readable capture; users can raise the threshold in
  Settings when they prefer lower model spend.
- Extraction caches are user-scoped. The previous global URL cache could reuse
  one customer's private transcript or shared caption for another customer.
- Local one-time sign-in is implemented for YouTube, Instagram, TikTok, X,
  LinkedIn and Facebook. The encrypted Playwright storage state is materialized into mode-0600
  browser and `yt-dlp` files for one extraction and deleted afterward.
- Settings and blocked-job review screens expose the social sign-in/retry flow.
- The connector screen no longer writes the literal secret `configured` and
  pretends OAuth succeeded.
- Production dependencies were updated and the audit is clean.
- `docs/COMMERCIALIZATION.md` now defines alpha, beta and paid-GA gates.

## Reel to skill (branch `claude/reel-to-skill`, BRD in `docs/REEL_TO_SKILL_BRD.md`)

- Skills are Claude Code folders: `_skills/<name>/SKILL.md` (frontmatter
  `name` + `description` only) with `references/source.md` and
  `references/source-transcript.md`. `implementation/skillFormat.ts` is the only
  writer; old flat `_skills/*.md` migrate on first touch (originals kept in
  `_skills/.migrated/`).
- Approved skills install into `~/.claude/skills` via the desktop bridge
  (`SKILL_INSTALL_MODE=bridge`, default) or the server (`direct`), with a backup
  in `.aiapp-backup/` and undo that restores it. Only text-only skills install
  without a tap; anything with code, shell, `allowed-tools` or links waits for
  the user to approve its exact SKILL.md.
- `ASR_PROVIDER=auto` is the default: OpenAI key → local Whisper (`whisper`,
  `faster-whisper`, `uvx --from openai-whisper whisper`) → typed
  `asr_setup_required` failure. `WHISPER_MODEL=small`.
- yt-dlp runs as `uvx yt-dlp` when not installed; public posts are fetched
  signed out first, operator cookies only on a login wall or empty media.
- Capture intent `skill` ("Make it a skill"): no triage, one authored
  `create_skill` item, auto-approved when text-only, trust dial still applies.
- `npm run skill -- <url>` downloads and transcribes with no server;
  `/reel-to-skill` in `.claude/skills/` drives it from Claude Code.
- Not verified against live Instagram from the build sandbox (its network
  blocks instagram.com); the path is covered by fake-binary tests. Run the
  manual test in the PR before relying on it.

## Running the useful local path

```bash
cp .env.example .env
npx playwright install chromium
# Configure at least one live model/vision provider and ASR provider in .env.
npm run build
npm start
```

Open `http://localhost:4000`, create an account, describe the user's real tools
and routine in Settings, and connect any private social account under **Private
social content**. The local sign-in flow opens a visible browser on the same
computer as the server.

## Commercial blockers still open

1. **Hosted private-content authentication.** `local_browser` is an owner-alpha
   implementation, not a multi-tenant SaaS design. Use an isolated remote
   browser/session broker before enabling it in a hosted service.
2. **Closed-loop implementation.** `create_skill` is agentic; several other item
   types still produce artifacts, connector records or reminders rather than
   completing the intended real-world action.
3. **Real connector OAuth.** Provider registration, callbacks, refresh/revoke
   handling and token validation remain unbuilt.
4. **Scheduling that performs work.** Scheduled tasks currently notify; they do
   not execute the saved action.
5. **Production operations and key management.** SQLite/local disk and
   JWT-derived secret encryption are suitable for an owner alpha, not paid SaaS.
   See `docs/COMMERCIALIZATION.md` for the full gates.

## Next engineering priority

Make the desktop bridge a bidirectional, verified action worker:

- ~~install approved skills into the user's real skill directory;~~ done
  (reel-to-skill, RS-3);
- append approved standing instructions to the real instruction file;
- install a genuine OS schedule whose action is the approved task; and
- report execution results and undo data to the server.

That work closes more of the product promise than adding another dashboard or
another nominal item type.
