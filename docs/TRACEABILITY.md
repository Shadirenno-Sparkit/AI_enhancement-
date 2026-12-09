# Requirements traceability

Every business requirement from BRD §8, mapped to where it is implemented and
where it is verified.

**Status key:** ✅ implemented · ◐ partially implemented (scope noted) ·
⬚ deliberately out of scope

---

## Capture (BRD §8.1)

| ID | Requirement | Status | Implementation | Verified by |
| --- | --- | --- | --- | --- |
| BR-C1 | One-tap share-sheet capture, no fields | ✅ | `web/public/sw.js` share-target handler, `manifest.webmanifest` `share_target` | `extraction.test.ts` "pulls a URL out of shared text" |
| BR-C2 | Native app **and** installable PWA | ◐ | PWA fully implemented. Native iOS/Android deferred — see note 1 | — |
| BR-C3 | Manual paste fallback | ✅ | `web/src/pages/Capture.tsx` | `pipeline.test.ts` capture flow |
| BR-C4 | Capture text shared alongside the link | ✅ | `shared/src/url.ts` `stripUrl`, `POST /v1/links` `sharedText` | `extraction.test.ts` |
| BR-C5 | Instant visual acknowledgement, no further interaction | ✅ | SW redirects to `#/captured`; `POST /v1/links` returns before processing | — |
| BR-C6 | Optional one-line note or tag *(Could)* | ✅ | `note` field on capture, fed to the analyzer as `user_note` | — |
| BR-C7 | Queue offline captures, submit on reconnect | ✅ | IndexedDB queue in `sw.js`, `shareQueue.ts` flush on load/online/sync | — |

## Understanding (BRD §8.2)

| ID | Requirement | Status | Implementation | Verified by |
| --- | --- | --- | --- | --- |
| BR-U1 | Retrieve full transcript/captions | ✅ | `ingestion/fetcher.ts` yt-dlp pass, `ingestion/subtitles.ts` | "prefers author captions over auto captions" |
| BR-U2 | Fall back to speech-to-text | ✅ | `providers/asr.ts` (OpenAI/Whisper-local/AssemblyAI/Deepgram), waterfall step 3 | "falls back to speech-to-text when no caption track exists" |
| BR-U3 | Read text-on-image and carousels | ✅ | `providers/vision.ts` multimodal + Tesseract fallback | "reads a text-on-image carousel through the vision path" |
| BR-U4 | Incorporate the post's own caption | ✅ | Waterfall step 0 → `post_description` | "deduplicates the same tip arriving from caption, audio and OCR" |
| BR-U5 | Record extraction method + confidence, flag low results | ✅ | `Provenance` + per-segment confidence; `lowConfidence` in `normalizer.ts` | "flags thin extractions from lossy sources", "does not cry wolf over a short but verbatim caption" |
| BR-U6 | YouTube, Instagram, TikTok, X, LinkedIn, Facebook | ✅ | `resolvePlatform` + per-platform strategy | "classifies every platform in the coverage matrix" |
| BR-U7 | Degrade gracefully with a clear message | ✅ | `describeFailure` in `transcript.ts`; typed `NEEDS_INPUT`/`FAILED` recovery | "reports plainly when nothing can be extracted" |

## Analysis & specification (BRD §8.3)

| ID | Requirement | Status | Implementation | Verified by |
| --- | --- | --- | --- | --- |
| BR-A1 | Extract every distinct tip | ✅ | `analysis/analyzer.ts` (Claude) + `heuristics.ts` (offline) | "extracts the real tips and ignores engagement bait" |
| BR-A2 | Plain-English summary | ✅ | `summaryPlainEnglish` → `03_summary.md` | `pipeline.test.ts` artifact assertions |
| BR-A3 | Technical spec of what Claude must do | ✅ | `renderTechnicalSpec` → `04_spec.md` | `pipeline.test.ts` |
| BR-A4 | Decompose into independently approvable items | ✅ | Typed `SpecItem[]`, one decision each | "never runs an item the user did not approve" |
| BR-A5 | Enough context per item to decide quickly | ✅ | `why`, `proposedMethod`, effort/impact, risk tier, `sourceExcerpts` | `GET /v1/specs/:id` shape |
| BR-A6 | Flag items needing a tool the user lacks | ✅ | `findMissingPrerequisites` against real connectors | "assigns scopes server-side and ignores what the model claims" |
| BR-A7 | Detect duplicates already implemented *(Could)* | ✅ | `markDuplicates` vs `previouslyApprovedItems` | — |
| — | **Never fabricate advice** | ✅ | Grounding rules plus labelled application fallback | "turns non-instructional content into a grounded application note" |

## Review & decision (BRD §8.4)

| ID | Requirement | Status | Implementation | Verified by |
| --- | --- | --- | --- | --- |
| BR-R1 | Notify when a spec is ready | ✅ | `notifications/notify.ts` `notifySpecReady` (in-app, push, email) | — |
| BR-R2 | Per-item approve/forgo, **defaulting to unselected** | ✅ | `pages/Review.tsx` — checkbox seeded from stored decision, else off | "never runs an item the user did not approve" |
| BR-R3 | Approve all / forgo all / any subset in one screen | ✅ | Bulk actions + per-item control | — |
| BR-R4 | Log every decision with timestamp | ✅ | `decisions` table, unique per item; `decisionStatsByType` | "records every autonomous action in the audit log" |
| BR-R5 | Light edits before approving *(Could)* | ✅ | `edits` on the decision, shallow-merged over item parameters | — |
| BR-R6 | Defer without losing it *(Could)* | ✅ | `defer` decision; surfaces in digest and library | — |

## Autonomous implementation (BRD §8.5)

| ID | Requirement | Status | Implementation | Verified by |
| --- | --- | --- | --- | --- |
| BR-I1 | Implement approved items autonomously | ✅ | `implementation/engine.ts` + typed handlers | "runs the full approve → implement loop" |
| BR-I2 | Use connectors and a browser agent when needed | ◐ | Connector model + `connect_tool`; browser agent opt-in via Playwright — see note 3 | — |
| BR-I3 | Bounded permission model, no out-of-scope actions | ✅ | `sandboxFor` recomputes scopes from item type; `ScopeViolation` | "gives each item type only the scopes it declares" |
| BR-I4 | Record every autonomous action | ✅ | `RunAction[]` + append-only `audit_log` → `07_run-log.md` | "records every autonomous action in the audit log" |
| BR-I5 | Schedule recurring/deferred work | ✅ | `schedule_task` handler, `cron.ts`, worker tick | `units.test.ts` cron suite |
| BR-I6 | Revert an implemented item where feasible *(Should)* | ✅ | Recorded undo steps, `POST …/revert/:itemId` | "reverts a reversible item" |
| BR-I7 | Clear per-item result | ✅ | `done`/`partial`/`needs_input`/`not_possible`/`skipped`/`dry_run` + one-line summary | "isolates a failing item from the rest of the run" |

## Artifacts & organization (BRD §8.6)

| ID | Requirement | Status | Implementation | Verified by |
| --- | --- | --- | --- | --- |
| BR-F1 | One subfolder per link under `AI Enhancement App/` | ✅ | `artifacts/fileManager.ts`, desktop bridge | "captures a link, files artifacts…" |
| BR-F2 | Source, transcript, insights, summary, spec, plan, run log | ✅ | `ARTIFACT_FILES` — all nine files | `pipeline.test.ts` asserts each file exists |
| BR-F3 | Meaningful folder names | ✅ | `YYYY-MM-DD__platform__short-title`, renamed after analysis | "produces browsable folder names"; folder-name assertion in `pipeline.test.ts` |
| BR-F4 | Top-level index of all links and status | ✅ | `_index.md` via `rebuildIndex` | `pipeline.test.ts` index assertion |

## Accounts & sharing (BRD §8.7)

| ID | Requirement | Status | Implementation | Verified by |
| --- | --- | --- | --- | --- |
| BR-S1 | Individual accounts with secure auth | ✅ | bcrypt(12), JWT access, rotating single-use refresh, rate limits | "rotates refresh tokens single-use", "does not leak whether an email exists" |
| BR-S2 | Per-user isolation of links, artifacts, credentials | ✅ | `user_id` on every table and every query; artifact root per user | "never exposes one user's links, specs or artifacts to another", "confines artifact reads" |
| BR-S3 | Per-user connectors and desktop destination | ✅ | `connectors` table (AES-256-GCM), `preferences.desktopFolder`, bridge | — |
| BR-S4 | Team/organization grouping *(Could)* | ⬚ | Not built — see note 4 | — |

---

## Non-functional requirements (BRD §11)

| Area | How it is met |
| --- | --- |
| Simplicity | One tap, zero fields, instant confirmation; capture returns before any processing |
| Performance | Fully asynchronous; capture confirms in well under 1s; cheapest-path-first + content-hash caching |
| Availability | Capture persists before enqueue; offline queue on-device; leases make crashed jobs re-runnable |
| Usability & accessibility | Mobile-first, one-handed (actions at thumb height), 44px+ targets, visible focus rings, `prefers-reduced-motion`, labelled controls, AA-contrast pairs in light and dark |
| Transparency | Provenance and confidence per segment; source excerpts per item; full run log and audit trail; `/v1/capabilities` states what is actually live |
| Security & privacy | TLS-first, encrypted connector secrets, per-user isolation, auto-redacting logs, user-initiated erasure, media retention purge |
| Legal / compliance | Public content plus the user's explicitly connected session; no paywall/DRM/access-control circumvention; SSRF-blocked downloads |
| Cost control | Per-link and per-user-per-day ceilings enforced before paid stages; per-provider pricing tables; live spend in Settings |
| Reliability of autonomy | Scope sandbox, dry-run, failure isolation, recorded undo, append-only audit |

## Success metrics (BRD §5)

The digest computes these from real data — `GET /v1/digest`:

| Metric | Where |
| --- | --- |
| Capture-to-action rate | `captureToActionRate` — links with ≥1 approved item ÷ links captured |
| Capture effort | 1 tap, 0 required fields (by construction) |
| Extraction confidence | `overallConfidence` per link; low-confidence list in the digest |
| Autonomous completion rate | Run item statuses, rolled up in `implemented` / `needsYou` |
| Backlog | `awaitingReview` |
| Cost | `totals.usd` |

---

## Notes on partial and out-of-scope items

**1 — Native mobile app (BR-C2).** The PWA implements the same share-target
capability without app-store review, and is the phase-0 deliverable in both
documents' rollout plans. A React Native / Expo client would reuse this backend
unchanged: it posts to the same `POST /v1/links` and renders the same
`GET /v1/specs/:id`. What it adds is an iOS Share Extension and Android
`ACTION_SEND` filter — genuinely useful on iOS, where PWA share targets are the
weakest, but it requires Apple/Google developer accounts and store review, which
is a distribution task rather than a build task.

**2 — Speech-to-text and vision are off by default.** Both are fully
implemented behind provider interfaces with four and two backends respectively.
They are off by default because they cost money per link. `.env.example`
documents exactly what to set, and Settings shows what is live.

**3 — Browser automation (BR-I2).** Implemented behind `ENABLE_BROWSER_AGENT`,
loaded dynamically so Playwright's ~300MB is not forced on every install. The
extraction path (rendering JS-heavy pages) works today. Driving a *sign-in* flow
is a different problem — it needs credential custody the security model
deliberately avoids, so `connect_tool` resolves to `needs_input` with setup steps
rather than pretending to have signed in for you.

**4 — Team/organization model (BR-S4).** Marked *Could* in the BRD and Phase 2
in both rollout plans. The data model is already per-user throughout, so adding
an `org_id` alongside `user_id` is additive rather than a restructure.

**5 — Connector OAuth.** The connector model, encrypted storage, prerequisite
matching and the `connect_tool` handler are built. What a production deployment
adds is the per-provider OAuth dance, which needs registered apps and callback
URLs per provider — configuration rather than architecture.

---

## Reel to skill ([REEL_TO_SKILL_BRD.md](REEL_TO_SKILL_BRD.md))

All tests below are in `packages/server/src/test/skills.test.ts` unless noted.

| ID | Requirement | Status | Implementation | Verified by |
| --- | --- | --- | --- | --- |
| RS-1 | Claude Code skill format: `<name>/SKILL.md`, frontmatter only `name` + `description`, provenance in `references/source.md`, idempotent migration of flat `_skills/*.md`, per-link copy kept | ✅ | `implementation/skillFormat.ts` (`writeSkill`, `migrateFlatSkills`), used by `handlers.ts` `createSkill` and `tools.ts` `list_skills`/`read_skill`/`write_skill` via `implementation/skillPersist.ts`; per-link copy at `artifacts/<name>/`; export walks folders (`api/routes/artifacts.ts`) | "accepts a good skill and renders only name and description as frontmatter", "moves flat _skills/*.md into folders, preserving content, and is idempotent", `agentic.test.ts` skill paths |
| RS-2 | skill-creator authoring; transcript as `references/source-transcript.md`; validator repairs or rejects | ✅ | `implementation/skillAuthoring.ts` (`SKILL_CREATOR_RULES`, `authorSkill`, offline `draftSkillOffline`, `fenceTranscript`); `validateSkill` in `skillFormat.ts`; rules also given to the agentic run (`agentic.ts`) and the `write_skill` tool | "repairs a bad name…", "rejects a missing description…", "shortens a description over 1024…", "moves a body over 500 lines…", "requires the name to match its folder", "adds a 'Use when' trigger…" |
| RS-3 | Install into Claude Code: `/v1/skills` routes, per-device install status, bridge install pass with backup, `safeJoin`, `SKILL_INSTALL_MODE`, undo restores backup | ✅ | `api/routes/skills.ts`, `repo/skills.ts`, `db/schema.sql` (`skills`, `skill_installs`), `implementation/skillInstall.ts` (direct mode), `desktop-bridge/src/bridge.js` `skillInstallPass`; undo via `uninstall_skill`/`restore_skill` steps in `handlers.ts` `undoItem` | "installs into CLAUDE_SKILLS_DIR with a backup, skips when current, and undo restores the backup", "refuses a file path that would escape…", "installs directly when SKILL_INSTALL_MODE=direct…", "requires auth and never shows one user another user's skill" |
| RS-4 | `ASR_PROVIDER=auto` default: OpenAI → local Whisper (`whisper`, `faster-whisper`, `uvx --from openai-whisper whisper`) → typed setup failure; `WHISPER_MODEL=small`; faster-whisper args; Settings shows live provider | ✅ | `providers/asr.ts` (`resolveAsr`, `detectLocalWhisper`, `whisperArgs`, `describeAsr`), `ingestion/transcript.ts` `asr_setup_required`, `orchestrator/pipeline.ts` `configure_provider`, `/v1/capabilities`, `web/src/pages/Settings.tsx`, `config.ts`, `.env.example` | "prefers OpenAI, then whisper, then faster-whisper, then uvx, then a typed setup failure", "turns audio with no speech-to-text into a typed setup failure, never 'no insight'" |
| RS-5 | yt-dlp via uvx; signed-out first, cookies only on login wall / empty media | ✅ | `ingestion/fetcher.ts` `resolveYtDlp`, `runYtDlp` / `runYtDlpOnce`; method `uvx:yt-dlp` | "falls back to `uvx yt-dlp` with identical arguments and records it", "tries signed out first and spends configured cookies only on a login wall" |
| RS-6 | "Make it a skill" intent: captures API, Capture toggle, share-target param; no triage threshold; exactly one `create_skill`; capture = approval; trust dial applies; text-only guardrail; Review shows name/description/install status | ✅ | `shared/src/types.ts` `CaptureIntent`; `api/routes/captures.ts`/`links.ts`; `orchestrator/skillPlan.ts`; pre-approval bound to SKILL.md hash in `api/routes/specs.ts` + `repo/skills.ts`; `web/public/sw.js` + `manifest.webmanifest`; `web/src/pages/Capture.tsx`, `Review.tsx` `SkillPanel` | "yields exactly one create_skill item, approved and run under the default trust posture", "still respects the trust dial…", "holds a skill with shell commands for an explicit tap…", "waits for the Install tap on a non-text-only skill, bound to the SKILL.md hash", "switches an already captured link to the skill path…" |
| RS-7 | Start from Claude Code: `npm run skill -- <url>` with no server; `.claude/skills/reel-to-skill/SKILL.md` | ✅ | `server/src/cli/skill.ts` (also `--validate`), root `package.json` `skill` script, `.claude/skills/reel-to-skill/SKILL.md` | "downloads and transcribes with no server, and prints the transcript and metadata paths" (also validates the repo skill) |
| RS-8 | Dedupe against close existing skills *(Could)* | ✅ | `findCloseMatch` + `writeSkill({ dedupe: true })` in `skillFormat.ts`; `list_skills` returns descriptions; repo skill step 6 | "updates a close existing skill instead of writing a near-copy" |
| RS-9 | Per-stage cost in the run log *(Could)* | ✅ | `jobs.stage_costs` + `addStageCost` (`repo/jobs.ts`), recorded in `pipeline.ts` / `skillPlan.ts` / `handlers.ts`, rendered by `writeRunLog` "Cost by stage" | asserted in "yields exactly one create_skill item…" |

---

## Open questions from the source documents

Both documents end with open questions. Where this implementation takes a
position, it is recorded here.

| Question | Position taken |
| --- | --- |
| Q1 — Desktop sync mechanism | **Both.** A dependency-free polling bridge (no inbound connection, writes only inside the destination) *and* a zip export for people who would rather not run anything. |
| Q2 — Platform priority beyond YouTube | Instagram and TikTok first — they are the hardest (no caption tracks) and the highest-volume for this content, so the ASR + OCR paths are built and tested rather than stubbed. |
| Q3 — Default trust posture | **Balanced**: safe items (skills, instructions, generated files) auto-implement on approval; anything that schedules, downloads, connects or executes asks again. Configurable per user. |
| Q4 — ASR / multimodal providers | Provider-agnostic with four ASR backends and two vision backends. Since RS-4 the default is `auto`: OpenAI when keyed, otherwise a free local Whisper when one is installed. |
| Q5 — Notification channel | In-app always (it cannot fail), push and email opt-in, with quiet hours batching to prevent the fatigue risk in BRD R7. |
| Q6 — Retention | Raw media purged after `MEDIA_RETENTION_DAYS` (default 14); derived text kept. User-initiated erasure removes everything and de-identifies the audit log rather than destroying it. |
| Q7 — Org/team model | Deferred to Phase 2, as both documents propose. |
