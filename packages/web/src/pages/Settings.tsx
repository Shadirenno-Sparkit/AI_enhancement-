import { useState } from 'react';
import type { RiskTier, SocialPlatform, TrustPosture, User } from '@aiapp/shared';
import { LIFE_DOMAINS, LIFE_DOMAIN_LABELS } from '@aiapp/shared';
import { api, type Capabilities } from '../api';
import { Badge, Disclosure, Notice, Spinner, relativeTime } from '../components/ui';
import { IconDownload } from '../components/icons';
import { useAsync } from '../hooks';
import { subscribeToPush } from '../shareQueue';

const POSTURES: { id: TrustPosture; title: string; description: string; tiers: RiskTier[] }[] = [
  {
    id: 'cautious',
    title: 'Ask me every time',
    description: 'Approval alone never runs anything — every item waits for a second confirmation.',
    tiers: [],
  },
  {
    id: 'balanced',
    title: 'Just do the safe ones',
    description:
      'Skills, instructions and generated files run as soon as you approve them. Schedules, downloads and connectors ask again.',
    tiers: ['safe'],
  },
  {
    id: 'just_do_it',
    title: 'Just do it',
    description: 'Everything you approve runs immediately, including connectors and downloads.',
    tiers: ['safe', 'moderate', 'sensitive'],
  },
];

const CONNECTOR_KINDS = [
  { kind: 'gmail', label: 'Email (Gmail)' },
  { kind: 'calendar', label: 'Calendar' },
  { kind: 'slack', label: 'Slack' },
  { kind: 'github', label: 'GitHub' },
  { kind: 'notion', label: 'Notion' },
  { kind: 'filesystem', label: 'Files' },
];

const SOCIAL_LABELS: Record<SocialPlatform, string> = {
  youtube: 'YouTube',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  x: 'X',
  linkedin: 'LinkedIn',
  facebook: 'Facebook',
};

/** A titled panel. Related preferences read as one thing instead of a flat
 *  scroll of seven equal-weight headings. */
function Group({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <section className="group">
      <div className="group__head">
        <h2 className="group__title">{title}</h2>
        {hint ? <p className="group__hint">{hint}</p> : null}
      </div>
      {children}
    </section>
  );
}

export function Settings({
  user,
  capabilities,
  onUserChanged,
  onSignOut,
  toast,
}: {
  user: User;
  capabilities: Capabilities | null;
  onUserChanged: (user: User) => void;
  onSignOut: () => void;
  toast: (message: string) => void;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [pendingSocial, setPendingSocial] = useState<{ platform: SocialPlatform; sessionId: string } | null>(null);
  const usage = useAsync(() => api.usage(), []);
  const connectors = useAsync(() => api.connectors(), []);
  const socialAccounts = useAsync(() => api.socialAccounts(), []);
  const schedules = useAsync(() => api.schedules(), []);

  const update = async (patch: Parameters<typeof api.preferences>[0]): Promise<void> => {
    setBusy(true);
    try {
      const result = await api.preferences(patch);
      onUserChanged(result.user);
      toast('Saved');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p className="lede" style={{ marginTop: 4 }}>
        Signed in as {user.email}
      </p>

      <Group
        title="How much should it just do?"
        hint="You always approve each item first. This controls what happens after you approve."
      >
        <div style={{ paddingBottom: 8 }}>
          {POSTURES.map((posture) => {
            const selected = user.preferences.trustPosture === posture.id;
            return (
              <label
                key={posture.id}
                className={selected ? 'option-card option-card--selected' : 'option-card'}
              >
                <input
                  type="radio"
                  name="posture"
                  checked={selected}
                  onChange={() => void update({ trustPosture: posture.id, autoImplementTiers: null })}
                />
                <div>
                  <strong>{posture.title}</strong>
                  <p className="muted" style={{ margin: '2px 0 0', fontSize: 14 }}>
                    {posture.description}
                  </p>
                </div>
              </label>
            );
          })}
        </div>

        <div className="group__row">
          <label className="checkbox-row" style={{ padding: 0 }}>
            <input
              type="checkbox"
              checked={user.preferences.dryRunFirst}
              onChange={(e) => void update({ dryRunFirst: e.target.checked })}
            />
            <span>
              <strong>Always preview first</strong>
              <br />
              <span className="muted" style={{ fontSize: 14 }}>
                Approving shows what would change instead of changing it. You then confirm to run for real.
              </span>
            </span>
          </label>
        </div>
      </Group>

      <Group
        title="About your life"
        hint="The single biggest lever on suggestion quality. Without it you get generic advice; with it, suggestions name your actual tools, places and people."
      >
        <div className="group__row">
          <label className="field__label" htmlFor="personal-context">
            Your tools, places, people and what you&rsquo;re working on
          </label>
          <textarea
            id="personal-context"
            className="textarea"
            style={{ minHeight: 130 }}
            defaultValue={user.preferences.personalContext ?? ''}
            placeholder={
              'e.g. I use Notion for planning and Apple Calendar for everything else. I work from home Tue/Thu ' +
              'and commute to the office Mon/Wed/Fri. I cook most nights, run three mornings a week, and I am ' +
              'trying to spend less time on my phone in the evenings. My partner and I share a grocery list.'
            }
            onBlur={(e) => {
              const next = e.target.value.trim();
              if (next !== (user.preferences.personalContext ?? '')) {
                void update({ personalContext: next || null });
              }
            }}
          />
          <p className="faint" style={{ margin: '6px 0 0' }}>
            Saved when you click away. Written in plain language &mdash; it goes to the model as-is.
          </p>
        </div>

        <div className="group__row">
          <label className="checkbox-row" style={{ padding: 0 }}>
            <input
              type="checkbox"
              checked={user.preferences.learnAboutMe}
              onChange={(e) => void update({ learnAboutMe: e.target.checked })}
            />
            <span>
              <strong>Suggest things the app notices about me</strong>
              <br />
              <span className="muted" style={{ fontSize: 14 }}>
                Suggestions wait on the You tab until you confirm them. They are never added silently.
              </span>
            </span>
          </label>
        </div>
      </Group>

      <Group
        title="Planning depth"
        hint="Every capture is read. Choose when the app should spend the deeper planning call automatically."
      >
        {[
          { value: 0, title: 'Plan every capture', description: 'Best utility: every successfully read capture becomes a plan or grounded experiment.' },
          { value: 0.55, title: 'Balance cost and depth', description: 'Lower-value captures wait behind a Plan this button.' },
          { value: 1.01, title: 'Ask before deep planning', description: 'Read and classify first; wait for you before the full plan.' },
        ].map((option) => (
          <label
            key={option.value}
            className={
              user.preferences.autoPlanThreshold === option.value
                ? 'option-card option-card--selected'
                : 'option-card'
            }
          >
            <input
              type="radio"
              name="planning-depth"
              checked={user.preferences.autoPlanThreshold === option.value}
              onChange={() => void update({ autoPlanThreshold: option.value })}
            />
            <div>
              <strong>{option.title}</strong>
              <p className="muted" style={{ margin: '2px 0 0', fontSize: 14 }}>
                {option.description}
              </p>
            </div>
          </label>
        ))}

        <div className="group__row">
          <strong>Do not make plans in these areas</strong>
          <div className="badge-row" style={{ marginTop: 10 }}>
            {LIFE_DOMAINS.filter((domain) => domain !== 'other').map((domain) => {
              const muted = user.preferences.mutedDomains.includes(domain);
              return (
                <label key={domain} className="checkbox-row" style={{ padding: '5px 8px' }}>
                  <input
                    type="checkbox"
                    checked={muted}
                    onChange={(event) => {
                      const next = event.target.checked
                        ? [...user.preferences.mutedDomains, domain]
                        : user.preferences.mutedDomains.filter((candidate) => candidate !== domain);
                      void update({ mutedDomains: next });
                    }}
                  />
                  <span>{LIFE_DOMAIN_LABELS[domain]}</span>
                </label>
              );
            })}
          </div>
        </div>
      </Group>

      <Group title="Notifications">
        <div className="group__row">
          <label className="checkbox-row" style={{ padding: 0 }}>
            <input
              type="checkbox"
              checked={user.preferences.weeklyDigest}
              onChange={(e) => void update({ weeklyDigest: e.target.checked })}
            />
            <span>
              <strong>Weekly digest</strong>
              <br />
              <span className="muted" style={{ fontSize: 14 }}>
                A Friday summary of what you captured, implemented, deferred and skipped.
              </span>
            </span>
          </label>
        </div>

        <div className="group__row">
          <div className="split">
            <div style={{ minWidth: 0 }}>
              <strong>Quiet hours</strong>
              <p className="muted" style={{ margin: 0, fontSize: 14 }}>
                Notifications inside this window are held until it ends.
              </p>
            </div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
              <input
                className="input tabular"
                type="number"
                min={0}
                max={23}
                style={{ width: 64 }}
                aria-label="Quiet hours start"
                value={user.preferences.quietHours?.start ?? 22}
                onChange={(e) =>
                  void update({
                    quietHours: { start: Number(e.target.value), end: user.preferences.quietHours?.end ?? 7 },
                  })
                }
              />
              <span className="faint">to</span>
              <input
                className="input tabular"
                type="number"
                min={0}
                max={23}
                style={{ width: 64 }}
                aria-label="Quiet hours end"
                value={user.preferences.quietHours?.end ?? 7}
                onChange={(e) =>
                  void update({
                    quietHours: { start: user.preferences.quietHours?.start ?? 22, end: Number(e.target.value) },
                  })
                }
              />
            </div>
          </div>
        </div>

        {capabilities?.pushPublicKey ? (
          <div className="group__row">
            <button
              className="btn btn--secondary btn--block"
              onClick={async () => {
                const subscription = await subscribeToPush(capabilities.pushPublicKey!);
                if (subscription) {
                  await api.savePushSubscription(subscription);
                  toast('Push notifications enabled');
                } else {
                  toast('Notification permission was not granted');
                }
              }}
            >
              Enable push notifications
            </button>
          </div>
        ) : null}
      </Group>

      <Group
        title="Private social content"
        hint="Sign in once in a separate browser window. The encrypted session is used only to read links your account can already view."
      >
        {socialAccounts.data?.accounts.map((account) => (
          <div key={account.platform} className="group__row">
            <div className="split">
              <div>
                <strong>{SOCIAL_LABELS[account.platform]}</strong>{' '}
                <Badge tone={account.connected ? 'success' : 'default'}>
                  {account.connected ? 'connected' : 'not connected'}
                </Badge>
                {pendingSocial?.platform === account.platform ? (
                  <p className="muted" style={{ margin: '6px 0 0', fontSize: 14 }}>
                    Finish signing in in the window that opened, then confirm here.
                  </p>
                ) : null}
              </div>
              <div className="btn-row" style={{ flexWrap: 'nowrap' }}>
                {pendingSocial?.platform === account.platform ? (
                  <>
                    <button
                      className="btn btn--sm"
                      onClick={async () => {
                        try {
                          await api.completeSocialSignIn(account.platform, pendingSocial!.sessionId);
                          setPendingSocial(null);
                          socialAccounts.reload();
                          toast(`${SOCIAL_LABELS[account.platform]} connected`);
                        } catch (err) {
                          toast(err instanceof Error ? err.message : 'Sign-in was not detected yet');
                        }
                      }}
                    >
                      I&rsquo;ve signed in
                    </button>
                    <button
                      className="btn btn--ghost btn--sm"
                      onClick={async () => {
                        await api.cancelSocialSignIn(account.platform, pendingSocial!.sessionId);
                        setPendingSocial(null);
                      }}
                    >
                      Cancel
                    </button>
                  </>
                ) : account.connected ? (
                  <button
                    className="btn btn--ghost btn--sm"
                    onClick={async () => {
                      await api.disconnectSocialAccount(account.platform);
                      socialAccounts.reload();
                      toast('Disconnected');
                    }}
                  >
                    Disconnect
                  </button>
                ) : (
                  <button
                    className="btn btn--secondary btn--sm"
                    disabled={pendingSocial !== null || socialAccounts.data?.mode !== 'local_browser'}
                    onClick={async () => {
                      try {
                        const session = await api.startSocialSignIn(account.platform);
                        setPendingSocial({ platform: account.platform, sessionId: session.sessionId });
                        toast(`Sign in to ${SOCIAL_LABELS[account.platform]} in the window that opened`);
                      } catch (err) {
                        toast(err instanceof Error ? err.message : 'Could not start sign-in');
                      }
                    }}
                  >
                    Sign in
                  </button>
                )}
              </div>
            </div>
          </div>
        ))}
        {socialAccounts.data?.mode !== 'local_browser' ? (
          <div className="group__row">
            <Notice kind="warning">
              This hosted deployment has no secure browser-session provider yet. Private social links must remain
              blocked instead of being misreported as having no insight.
            </Notice>
          </div>
        ) : null}
      </Group>

      <Group
        title="Connectors"
        hint="Items that depend on a tool you have not connected are flagged rather than silently skipped."
      >
        {connectors.data?.connectors.filter((connector) => !connector.kind.startsWith('social-')).map((connector) => (
          <div key={connector.connectorId} className="group__row">
            <div className="split">
              <div>
                <strong>{connector.label}</strong>{' '}
                <Badge tone={connector.configured ? 'success' : 'warning'}>
                  {connector.configured ? 'connected' : 'not configured'}
                </Badge>
              </div>
              <button
                className="btn btn--ghost btn--sm"
                onClick={async () => {
                  await api.deleteConnector(connector.kind);
                  connectors.reload();
                  toast('Removed');
                }}
              >
                Remove
              </button>
            </div>
          </div>
        ))}

        {CONNECTOR_KINDS.some(
          (candidate) => !connectors.data?.connectors.some((existing) => existing.kind === candidate.kind),
        ) ? (
          <div className="group__row">
            <Notice kind="warning">
              Tool OAuth is not implemented yet. This build no longer marks a tool connected without completing a
              real authorization flow.
            </Notice>
          </div>
        ) : null}
      </Group>

      {schedules.data && schedules.data.tasks.length > 0 ? (
        <Group title="Scheduled routines">
          {schedules.data.tasks.map((task) => (
            <div key={task.taskId} className="group__row">
              <div className="split">
                <div style={{ minWidth: 0 }}>
                  <strong>{task.name}</strong>
                  <p className="faint" style={{ margin: 0 }}>
                    {task.humanReadable}
                    {task.nextRunAt ? ` · next ${relativeTime(task.nextRunAt)}` : ''}
                  </p>
                </div>
                <div className="btn-row" style={{ flexWrap: 'nowrap' }}>
                  <button
                    className="btn btn--ghost btn--sm"
                    onClick={async () => {
                      await api.setSchedule(task.taskId, !task.enabled);
                      schedules.reload();
                    }}
                  >
                    {task.enabled ? 'Pause' : 'Resume'}
                  </button>
                  <button
                    className="btn btn--ghost btn--sm"
                    onClick={async () => {
                      await api.deleteSchedule(task.taskId);
                      schedules.reload();
                      toast('Removed');
                    }}
                  >
                    Delete
                  </button>
                </div>
              </div>
            </div>
          ))}
        </Group>
      ) : null}

      <Group title="Usage & budget">
        <div className="group__row">
          {usage.data ? (
            <div className="grid-2">
              <div className="stat">
                <div className="stat__value">${usage.data.today.usd.toFixed(3)}</div>
                <div className="stat__label">
                  spent today of ${usage.data.limits.maxUsdPerUserPerDay.toFixed(2)}
                </div>
              </div>
              <div className="stat">
                <div className="stat__value">{usage.data.total.jobs}</div>
                <div className="stat__label">links processed</div>
              </div>
              <div className="stat">
                <div className="stat__value">{Math.round(usage.data.today.asrSeconds)}s</div>
                <div className="stat__label">speech-to-text today</div>
              </div>
              <div className="stat">
                <div className="stat__value">${usage.data.total.usd.toFixed(3)}</div>
                <div className="stat__label">total spend</div>
              </div>
            </div>
          ) : (
            <p className="muted" style={{ margin: 0 }}>
              <Spinner label="Loading" /> Loading usage…
            </p>
          )}
        </div>
      </Group>

      <Group title="Your data">
        <div className="group__row">
          <div className="btn-row">
            <a className="btn btn--secondary" href={api.exportAllUrl()} download>
              <IconDownload size={15} />
              Export everything
            </a>
            <button className="btn btn--secondary" onClick={onSignOut} disabled={busy}>
              Sign out
            </button>
          </div>
        </div>

        <div className="group__row" style={{ marginLeft: -16, marginRight: -16 }}>
          <Disclosure summary="Delete my data">
            <p className="muted" style={{ fontSize: 14 }}>
              Removes every link, transcript, spec, decision, run and artifact belonging to you. The audit log is
              kept but de-identified. This cannot be undone.
            </p>
            <button
              className="btn btn--danger btn--block"
              onClick={async () => {
                if (!window.confirm('Delete all your links, specs and artifacts? This cannot be undone.')) return;
                await api.deleteAllData(true);
                toast('Your data has been deleted');
                window.location.hash = '/library';
              }}
            >
              Delete all my data
            </button>
          </Disclosure>
        </div>
      </Group>

      {!capabilities?.analysis.live ? (
        <Notice kind="info">
          <strong>Running without a model key.</strong> Text links still use the built-in rule-based analyzer, but
          model vision and full semantic analysis are unavailable. Video that depends on speech or on-screen text
          will remain a visible setup failure until ASR/vision is configured. Add <code>OPENAI_API_KEY</code> (or{' '}
          <code>ANTHROPIC_API_KEY</code>) to <code>.env</code> and restart the server; config is read at boot,
          so a running server will not pick it up.
        </Notice>
      ) : null}

      {/* RS-4: speech-to-text is free when a local Whisper is installed, so say
          which one is in use — or exactly what to install — up front. */}
      {capabilities ? (
        <Notice kind={capabilities.speechToText.live ? 'info' : 'warning'}>
          <strong>Speech-to-text:</strong>{' '}
          {capabilities.speechToText.live
            ? `${capabilities.speechToText.provider === 'whisper-local' ? 'local Whisper (free)' : capabilities.speechToText.provider}${
                capabilities.speechToText.detail ? ` — ${capabilities.speechToText.detail}` : ''
              }`
            : `not available. ${capabilities.speechToText.detail ?? ''}`}
        </Notice>
      ) : null}

      {/* Deployment diagnostics are for whoever is running the server, not for
          the person deciding what to approve. Collapsed, and last. */}
      <p className="section-label">Diagnostics</p>
      <div className="card" style={{ padding: 0 }}>
        <Disclosure summary="This deployment">
          {capabilities ? (
            <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 14px', fontSize: 14 }}>
              <dt className="faint">Analysis</dt>
              <dd style={{ margin: 0 }}>
                {capabilities.analysis.provider}{' '}
                <Badge tone={capabilities.analysis.live ? 'success' : 'warning'}>
                  {capabilities.analysis.live ? 'live' : 'offline analyzer'}
                </Badge>
              </dd>
              <dt className="faint">Speech-to-text</dt>
              <dd style={{ margin: 0 }}>
                {capabilities.speechToText.provider}{' '}
                <Badge tone={capabilities.speechToText.live ? 'success' : 'warning'}>
                  {capabilities.speechToText.live ? 'live' : 'disabled'}
                </Badge>
                {capabilities.speechToText.detail ? (
                  <span className="faint" style={{ display: 'block' }}>
                    {capabilities.speechToText.detail}
                  </span>
                ) : null}
              </dd>
              {capabilities.skillInstall ? (
                <>
                  <dt className="faint">Skill install</dt>
                  <dd style={{ margin: 0 }}>
                    {capabilities.skillInstall.mode === 'bridge'
                      ? 'by the desktop bridge into ~/.claude/skills'
                      : capabilities.skillInstall.mode === 'direct'
                        ? `by this server into ${capabilities.skillInstall.directory ?? '~/.claude/skills'}`
                        : 'off'}
                  </dd>
                </>
              ) : null}
              <dt className="faint">Vision / OCR</dt>
              <dd style={{ margin: 0 }}>
                {capabilities.vision.provider}{' '}
                <Badge tone={capabilities.vision.live ? 'success' : 'warning'}>
                  {capabilities.vision.live ? 'live' : 'disabled'}
                </Badge>
              </dd>
              <dt className="faint">Browser agent</dt>
              <dd style={{ margin: 0 }}>
                <Badge tone={capabilities.browserAgent ? 'success' : 'default'}>
                  {capabilities.browserAgent ? 'enabled' : 'off'}
                </Badge>
              </dd>
              <dt className="faint">Private social sign-in</dt>
              <dd style={{ margin: 0 }}>
                <Badge tone={capabilities.socialAuth.available ? 'success' : 'warning'}>
                  {capabilities.socialAuth.available ? capabilities.socialAuth.mode : 'not configured'}
                </Badge>
              </dd>
            </dl>
          ) : null}
        </Disclosure>
      </div>
    </>
  );
}
