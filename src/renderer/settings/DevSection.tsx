// The settings window's «Dev companion» section (plan M4-19, SPEC §7 / §9, ADR 018 / 019, UI-GUIDE §3): four feature
// switches (hooks, MCP, git / CI, notices; all off by default), the local server's status (with «New port» when the
// port is taken), the Claude Code configs shown masked with «Copy» (main writes the real text to the clipboard: the
// token never reaches this page), «Change token» behind a confirmation, the repo picker (main resolves the folder's
// GitHub slug; the page shows it and stores it only after «Yes, watch»), the `gh` state with its hints, the last
// Claude Code event and the handoffs waiting for Claude Code with «Withdraw» (confirmed). Main pushes the view
// (`dev:status`); the server line and the watcher's issue are polite live regions, so a change is announced. Times are
// absolute (date and time), so nothing here reads a clock while it renders (M4-24).
// M4b (ADR 021, plan Design «DevSection»): while hooks or MCP is on, the first row is «Connect to Claude Code»: the two
// plugin commands (constants, no token) with «Copy», a restart hint, the connection status from main's `claudeCode`
// codes (plugin / manual / none, «both» = double events, the server not running, the connection file's problems,
// another port with «Use port 47311» behind a confirmation), the `/mcp` → Reconnect hint, «Check connection», and the
// update / uninstall commands in small print. The manual configs move into a collapsed `<details>` that «copy again» opens.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useStore } from 'zustand';
import type { Locale, MessageKey, Translate } from '../../i18n/translator.ts';
import { DEV_PLUGIN_PORT } from '../../content/dev.ts';
import { CLAUDE_CODE_COMMANDS, PLUGIN_MCP_SERVER_ID } from '../../shared/claude-code.ts';
import type { DevSnippet } from '../../shared/ipc.ts';
import { cx } from '../shared/cx.ts';
import { COPY_FEEDBACK_MS } from '../shared/feedback.ts';
import shared from '../shared/shared.module.css';
import { withSlots } from '../shared/slots.tsx';
import { NoteLine, Row, type Note } from './AiSection.tsx';
import type { ConfirmRequest } from './ConfirmDialog.tsx';
import { formatWhen } from './format.ts';
import styles from './Settings.module.css';
import type { DevRepo, DevView, PickOutcome, Settings } from './store.ts';

/** The section heading: the nav's «Dev companion» lands here (tabIndex -1). */
export const DEV_HEADING_ID = 'settings-dev-title';

type Feature = 'hooks' | 'mcp' | 'ci' | 'notices';
const FEATURES: readonly Feature[] = ['hooks', 'mcp', 'ci', 'notices'];
const FEATURE_KEYS: Record<Feature, { readonly title: MessageKey; readonly desc: MessageKey }> = {
  hooks: { title: 'settings.dev.hooks.title', desc: 'settings.dev.hooks.desc' },
  mcp: { title: 'settings.dev.mcp.title', desc: 'settings.dev.mcp.desc' },
  ci: { title: 'settings.dev.ci.title', desc: 'settings.dev.ci.desc' },
  notices: { title: 'settings.dev.notices.title', desc: 'settings.dev.notices.desc' },
};

/** A pick refusal, a confirm refusal or the watcher's issue, as the user reads it (`cancelled` says nothing). */
type DevCode =
  | Exclude<Extract<PickOutcome, { kind: string }>['kind'], 'ok' | 'cancelled'>
  | NonNullable<DevView['issue']>
  | 'no-pending';
const CODE_KEYS: Record<DevCode, MessageKey> = {
  'not-installed': 'settings.dev.code.not-installed',
  'unsupported-git': 'settings.dev.code.unsupported-git',
  'not-authed': 'settings.dev.code.not-authed',
  'not-found': 'settings.dev.code.not-found',
  'rate-limited': 'settings.dev.code.rate-limited',
  failed: 'settings.dev.code.failed',
  timeout: 'settings.dev.code.timeout',
  'too-large': 'settings.dev.code.too-large',
  'unsupported-repo': 'settings.dev.code.unsupported-repo',
  'no-branch': 'settings.dev.code.no-branch',
  invalid: 'settings.dev.code.invalid',
  'invalid-path': 'settings.dev.code.invalid-path',
  'not-repo': 'settings.dev.code.not-repo',
  'no-origin': 'settings.dev.code.no-origin',
  'not-github': 'settings.dev.code.not-github',
  superseded: 'settings.dev.code.superseded',
  busy: 'settings.dev.code.busy',
  'no-pending': 'settings.dev.code.no-pending',
};

const ROTATE_KEYS: Record<'no-secrets' | 'locked' | 'write-failed', MessageKey> = {
  'no-secrets': 'settings.dev.rotate.no-secrets',
  locked: 'settings.dev.rotate.locked',
  'write-failed': 'settings.dev.rotate.write-failed',
};

const failureNote = (outcome: 'rate-limited' | 'failed'): Note => ({
  key: outcome === 'rate-limited' ? 'settings.error.rate' : 'settings.error.failed',
  tone: 'bad',
});

/** A switch that main did not flip: it says the setting stayed as it was (M4-24). */
const unchangedNote = (outcome: 'rate-limited' | 'failed'): Note => ({
  key: outcome === 'rate-limited' ? 'settings.dev.switch.rate' : 'settings.dev.switch.failed',
  tone: 'bad',
});

/** A check or a port move main did not run: nothing was being saved, so it does not say so (M4B-08 review). */
const requestNote = (outcome: 'rate-limited' | 'failed'): Note => ({
  key: outcome === 'rate-limited' ? 'settings.dev.code.rate-limited' : 'settings.dev.cc.requestFailed',
  tone: 'bad',
});

/** Where a port move ended: main falls back to another port, or stops the server when it can't make a new token. */
const movedNote = (server: DevView['server']): Note => {
  if (server.kind !== 'listening')
    return { key: 'settings.dev.cc.usePort.stopped', values: { default: DEV_PLUGIN_PORT }, tone: 'bad' };
  return server.port === DEV_PLUGIN_PORT
    ? { key: 'settings.dev.cc.usePort.done', tone: 'ok' }
    : { key: 'settings.dev.cc.usePort.taken', values: { port: server.port, default: DEV_PLUGIN_PORT }, tone: 'bad' };
};

/** A busy flag with a guarded runner: a second press while the first runs does nothing (`aria-disabled`). */
function useBusy(): readonly [boolean, (run: () => Promise<void>) => void] {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const start = (run: () => Promise<void>): void => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    void run().finally(() => {
      running.current = false;
      setBusy(false);
    });
  };
  return [busy, start];
}

/** On / off switch (UI-GUIDE §3 «Switch»): `role="switch"`, named by the row title, described by its description. */
function FeatureRow({
  feature,
  on,
  settings,
  t,
}: {
  readonly feature: Feature;
  readonly on: boolean;
  readonly settings: Settings;
  readonly t: Translate;
}) {
  const titleId = useId();
  const descId = useId();
  const [busy, run] = useBusy();
  const [note, setNote] = useState<Note>();
  const keys = FEATURE_KEYS[feature];
  return (
    <Row title={t(keys.title)} titleId={titleId} desc={<span id={descId}>{t(keys.desc)}</span>}>
      <div className={styles.switchLine}>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby={titleId}
          aria-describedby={descId}
          aria-disabled={busy}
          className={styles.switch}
          onClick={() => {
            run(async () => {
              setNote(undefined);
              const outcome = await settings.actions.setDev({ [feature]: !on });
              if (outcome !== 'ok') setNote(unchangedNote(outcome));
            });
          }}
        >
          <span className={styles.switchKnob} />
        </button>
        <span className={styles.switchState} aria-hidden="true">
          {t(on ? 'settings.dev.on' : 'settings.dev.off')}
        </span>
      </div>
      <NoteLine note={note} t={t} />
    </Row>
  );
}

function ServerRow({
  view,
  settings,
  t,
}: {
  readonly view: DevView;
  readonly settings: Settings;
  readonly t: Translate;
}) {
  const [busy, run] = useBusy();
  const [note, setNote] = useState<Note>();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const { server } = view;
  const status =
    server.kind === 'listening'
      ? t('settings.dev.server.listening', { port: server.port })
      : t(
          server.kind === 'off'
            ? 'settings.dev.server.off'
            : server.kind === 'port-busy'
              ? 'settings.dev.server.port-busy'
              : 'settings.dev.server.no-secrets',
        );
  const tokenNote: MessageKey | undefined =
    view.token === 'locked'
      ? 'settings.dev.token.locked'
      : view.token === 'no-secrets'
        ? 'settings.dev.token.no-secrets'
        : undefined;
  return (
    <Row title={t('settings.dev.server.title')} titleRef={titleRef} desc={t('settings.dev.server.desc')}>
      <p role="status" className={cx(styles.statusLine, server.kind === 'listening' && styles.statusOk)}>
        {status}
      </p>
      {tokenNote === undefined ? null : <p className={styles.rowDesc}>{t(tokenNote)}</p>}
      {server.kind === 'port-busy' ? (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.button}
            aria-disabled={busy}
            onClick={() => {
              run(async () => {
                setNote(undefined);
                const outcome = await settings.actions.newPort();
                if (outcome === 'ok') {
                  // Main may have stopped the server instead (no new token): the status line above says so.
                  const dev = settings.store.getState().dev;
                  if (dev.kind === 'ready' && dev.view.server.kind === 'listening')
                    setNote({ key: 'settings.dev.newPort.done', tone: 'ok' });
                  // The button goes away once the new port listens: the row's title takes focus (the status line is a
                  // live region that announces the change itself; focusing it too would read it twice).
                  titleRef.current?.focus();
                } else setNote(failureNote(outcome));
              });
            }}
          >
            {t('settings.dev.newPort')}
          </button>
        </div>
      ) : null}
      <NoteLine note={note} t={t} />
    </Row>
  );
}

const SNIPPET_LABELS: Record<DevSnippet, MessageKey> = {
  hooks: 'settings.dev.snippet.hooks',
  'mcp-add': 'settings.dev.snippet.mcp',
  'plugin-marketplace': 'settings.dev.cc.step.marketplace',
  'plugin-install': 'settings.dev.cc.step.install',
};

/**
 * One snippet (a masked config or a plugin command) with its «Copy» button; the result shows for `COPY_FEEDBACK_MS` in
 * a polite live region.
 */
function Snippet({
  snippet,
  text,
  settings,
  t,
}: {
  readonly snippet: DevSnippet;
  readonly text: string;
  readonly settings: Settings;
  readonly t: Translate;
}) {
  const labelId = useId();
  const [busy, run] = useBusy();
  const [result, setResult] = useState<Note>();
  useEffect(() => {
    if (result === undefined) return;
    const timer = setTimeout(() => {
      setResult(undefined);
    }, COPY_FEEDBACK_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [result]);
  const hooks = snippet === 'hooks';
  // A plugin command is one line to paste: it scrolls sideways instead of wrapping inside a name (M4B-08 review).
  const command = snippet === 'plugin-marketplace' || snippet === 'plugin-install';
  return (
    <div className={styles.snippet}>
      <p id={labelId} className={styles.snippetLabel}>
        {t(SNIPPET_LABELS[snippet])}
      </p>
      <pre
        className={cx(styles.code, hooks && styles.codeTall, command && styles.codeCommand)}
        role="region"
        tabIndex={0}
        aria-labelledby={labelId}
      >
        {text}
      </pre>
      <div className={cx(styles.actions, styles.copyLine)}>
        <button
          type="button"
          className={styles.button}
          aria-describedby={labelId}
          aria-disabled={busy}
          onClick={() => {
            run(async () => {
              const outcome = await settings.actions.copySnippet(snippet);
              setResult(
                outcome === 'ok'
                  ? { key: 'settings.dev.copied', tone: 'ok' }
                  : outcome === 'not-listening'
                    ? { key: 'settings.dev.copy.not-listening', tone: 'bad' }
                    : failureNote(outcome),
              );
            });
          }}
        >
          {t('settings.dev.copy')}
        </button>
        <NoteLine note={result} t={t} />
      </div>
    </div>
  );
}

const FILE_KEYS: Record<'failed' | 'temp-profile' | 'missing' | 'mismatch', MessageKey> = {
  failed: 'settings.dev.cc.file.failed',
  'temp-profile': 'settings.dev.cc.file.tempProfile',
  missing: 'settings.dev.cc.file.missing',
  mismatch: 'settings.dev.cc.file.mismatch',
};

/** «Connect to Claude Code» (M4b): the plugin path first; codes from main, words from the active locale. */
function ClaudeCodeRow({
  view,
  settings,
  locale,
  t,
  confirm,
}: {
  readonly view: DevView;
  readonly settings: Settings;
  readonly locale: Locale;
  readonly t: Translate;
  readonly confirm: (request: ConfirmRequest) => void;
}) {
  const [busy, run] = useBusy();
  const [moving, setMoving] = useState(false);
  const [note, setNote] = useState<Note>();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const { claudeCode: cc, server } = view;
  const status =
    cc.last === null
      ? t('settings.dev.cc.status.none')
      : t(cc.last.via === 'plugin' ? 'settings.dev.cc.status.plugin' : 'settings.dev.cc.status.manual', {
          time: formatWhen(locale, cc.last.at),
        });
  const fileProblem = cc.file === 'written' || cc.file === 'off' ? undefined : FILE_KEYS[cc.file];
  const otherPort = cc.mcpPort === 'other' && server.kind === 'listening' ? server.port : undefined;
  // «In place» holds only while main says so: a later push may take the file away.
  const shownNote = note?.key === 'settings.dev.cc.checkOk' && cc.file !== 'written' ? undefined : note;
  const cmd = (text: string): ReactNode => <code className={styles.mono}>{text}</code>;

  const check = (): void => {
    run(async () => {
      setNote(undefined);
      const outcome = await settings.actions.checkConnection();
      if (outcome !== 'ok') {
        setNote(requestNote(outcome));
        return;
      }
      const dev = settings.store.getState().dev;
      // A problem shows as the row's own server / file line (from the view); only «in place» needs saying here.
      if (dev.kind === 'ready' && dev.view.claudeCode.file === 'written')
        setNote({ key: 'settings.dev.cc.checkOk', tone: 'ok' });
    });
  };
  const usePort = (): void => {
    if (moving) return;
    confirm({
      title: 'settings.dev.cc.usePort.confirm.title',
      body: 'settings.dev.cc.usePort.confirm.body',
      bodyValues: { default: DEV_PLUGIN_PORT },
      confirm: 'settings.dev.cc.usePort.confirm.confirm',
      onConfirm: async () => {
        setMoving(true);
        try {
          const outcome = await settings.actions.newPort();
          const dev = settings.store.getState().dev;
          if (outcome !== 'ok') setNote(requestNote(outcome));
          else if (dev.kind === 'ready') setNote(movedNote(dev.view.server));
        } finally {
          setMoving(false);
        }
      },
      // The button goes away once the plugin port listens: the row's title takes focus.
      fallbackFocus: () => titleRef.current,
    });
  };

  return (
    <Row title={t('settings.dev.cc.title')} titleRef={titleRef} desc={t('settings.dev.cc.desc')}>
      <Snippet snippet="plugin-marketplace" text={CLAUDE_CODE_COMMANDS.marketplace} settings={settings} t={t} />
      <Snippet snippet="plugin-install" text={CLAUDE_CODE_COMMANDS.install} settings={settings} t={t} />
      <p className={styles.rowDesc}>{t('settings.dev.cc.restartHint')}</p>
      <p role="status" className={cx(styles.statusLine, cc.last?.via === 'plugin' && !cc.both && styles.statusOk)}>
        {status}
      </p>
      <NoteLine note={cc.both ? { key: 'settings.dev.cc.status.both', tone: 'bad' } : undefined} t={t} />
      <NoteLine
        note={server.kind === 'listening' ? undefined : { key: 'settings.dev.cc.notRunning', tone: 'bad' }}
        t={t}
      />
      <NoteLine note={fileProblem === undefined ? undefined : { key: fileProblem, tone: 'bad' }} t={t} />
      {otherPort === undefined ? null : (
        <div className={cx(styles.box, styles.boxWarn)}>
          <p className={styles.boxBody}>
            {t('settings.dev.cc.port.other', { port: otherPort, default: DEV_PLUGIN_PORT })}
          </p>
          <div className={styles.actions}>
            <button type="button" className={styles.button} aria-disabled={moving} onClick={usePort}>
              {t('settings.dev.cc.usePort', { default: DEV_PLUGIN_PORT })}
            </button>
          </div>
        </div>
      )}
      {view.mcp ? (
        <p className={styles.rowDesc}>
          {withSlots(t, 'settings.dev.cc.status.mcpReconnect', {
            cmd: cmd('/mcp'),
            server: cmd(PLUGIN_MCP_SERVER_ID),
          })}
        </p>
      ) : null}
      <div className={styles.actions}>
        <button type="button" className={styles.button} aria-disabled={busy} onClick={check}>
          {busy ? t('settings.dev.cc.checking') : t('settings.dev.cc.check')}
        </button>
      </div>
      <NoteLine note={shownNote} t={t} />
      <dl className={styles.ccMaintain}>
        <dt>{t('settings.dev.cc.update')}</dt>
        {CLAUDE_CODE_COMMANDS.update.map((line) => (
          <dd key={line} className={styles.mono}>
            {line}
          </dd>
        ))}
        <dt>{t('settings.dev.cc.uninstall')}</dt>
        {CLAUDE_CODE_COMMANDS.uninstall.map((line) => (
          <dd key={line} className={styles.mono}>
            {line}
          </dd>
        ))}
      </dl>
    </Row>
  );
}

/** The manual M4 configs, collapsed under the plugin row; «copy again» opens them (the user must act there). */
function ManualSetup({
  view,
  settings,
  t,
  confirm,
}: {
  readonly view: DevView;
  readonly settings: Settings;
  readonly t: Translate;
  readonly confirm: (request: ConfirmRequest) => void;
}) {
  const [open, setOpen] = useState(view.copyAgain);
  useEffect(() => {
    if (view.copyAgain) setOpen(true);
  }, [view.copyAgain]);
  return (
    <details
      className={styles.manual}
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
    >
      <summary className={styles.summary}>{t('settings.dev.cc.manual.title')}</summary>
      <ConfigRow view={view} settings={settings} t={t} confirm={confirm} />
    </details>
  );
}

function ConfigRow({
  view,
  settings,
  t,
  confirm,
}: {
  readonly view: DevView;
  readonly settings: Settings;
  readonly t: Translate;
  readonly confirm: (request: ConfirmRequest) => void;
}) {
  const [note, setNote] = useState<Note>();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const rotateNoteId = useId();
  const { snippets } = view;
  const rotate = (): void => {
    confirm({
      title: 'settings.dev.rotate.confirm.title',
      body: 'settings.dev.rotate.confirm.body',
      confirm: 'settings.dev.rotate.confirm.confirm',
      onConfirm: async () => {
        const outcome = await settings.actions.rotateToken();
        setNote(
          outcome === 'ok'
            ? { key: 'settings.dev.rotate.done', tone: 'ok' }
            : outcome === 'rate-limited' || outcome === 'failed'
              ? failureNote(outcome)
              : { key: ROTATE_KEYS[outcome], tone: 'bad' },
        );
      },
      fallbackFocus: () => titleRef.current,
    });
  };
  return (
    <div className={styles.row}>
      <div className={styles.rowText}>
        <h3 id={titleId} ref={titleRef} className={styles.rowTitle} tabIndex={-1}>
          {t('settings.dev.config.title')}
        </h3>
        <p className={styles.rowDesc}>{t('settings.dev.config.desc')}</p>
      </div>
      <div className={styles.rowControl}>
        {view.copyAgain ? (
          <div className={cx(styles.box, styles.boxWarn)} role="group" aria-labelledby="settings-dev-copy-again">
            <h4 id="settings-dev-copy-again" className={styles.boxTitle}>
              {t('settings.dev.copyAgain.title')}
            </h4>
            <p className={styles.boxBody}>{t('settings.dev.copyAgain.body')}</p>
          </div>
        ) : null}
        {snippets.kind === 'ready' ? (
          <>
            {view.hooks ? <Snippet snippet="hooks" text={snippets.hooks} settings={settings} t={t} /> : null}
            {view.mcp ? <Snippet snippet="mcp-add" text={snippets.mcpAdd} settings={settings} t={t} /> : null}
            <div className={styles.actions}>
              <button type="button" className={styles.danger} aria-describedby={rotateNoteId} onClick={rotate}>
                {t('settings.dev.rotate')}
              </button>
              <span id={rotateNoteId} className={shared.visuallyHidden}>
                {t('settings.dev.rotate.confirm.body')}
              </span>
            </div>
          </>
        ) : (
          <p className={styles.prose}>{t('settings.dev.config.notListening')}</p>
        )}
        <NoteLine note={note} t={t} />
      </div>
    </div>
  );
}

function RepoRow({
  view,
  settings,
  t,
}: {
  readonly view: DevView;
  readonly settings: Settings;
  readonly t: Translate;
}) {
  const [pending, setPending] = useState<DevRepo>();
  const [note, setNote] = useState<Note>();
  const [busy, run] = useBusy();
  const pickRef = useRef<HTMLButtonElement>(null);
  const confirmTitleRef = useRef<HTMLHeadingElement>(null);
  const confirmTitleId = useId();
  const descId = useId();
  /** Where focus goes after the confirm step closes (it re-renders the pick button). */
  const focusPick = useRef(false);
  useEffect(() => {
    if (pending !== undefined) confirmTitleRef.current?.focus();
    else if (focusPick.current) {
      focusPick.current = false;
      pickRef.current?.focus();
    }
  }, [pending]);
  const { repo } = view;

  const pick = (): void => {
    run(async () => {
      setNote(undefined);
      const outcome = await settings.actions.pickRepo();
      if (outcome.kind === 'ok') setPending(outcome.repo);
      // The user closed the dialog: nothing to say.
      else if (outcome.kind !== 'cancelled') setNote({ key: CODE_KEYS[outcome.kind], tone: 'bad' });
    });
  };
  const closeConfirm = (next: Note | undefined): void => {
    focusPick.current = true;
    setPending(undefined);
    setNote(next);
  };
  const accept = (): void => {
    if (pending === undefined) return;
    const slug = pending.slug;
    run(async () => {
      const outcome = await settings.actions.confirmRepo();
      closeConfirm(
        outcome === 'ok'
          ? { key: 'settings.dev.repo.watching', values: { slug }, tone: 'ok' }
          : { key: CODE_KEYS[outcome], tone: 'bad' },
      );
    });
  };
  const clear = (): void => {
    run(async () => {
      const outcome = await settings.actions.clearRepo();
      focusPick.current = false;
      pickRef.current?.focus();
      setNote(outcome === 'ok' ? { key: 'settings.dev.repo.cleared', tone: 'ok' } : failureNote(outcome));
    });
  };

  let current: ReactNode;
  if (repo === null) current = <p className={styles.prose}>{t('settings.dev.repo.none')}</p>;
  else
    current = (
      <dl className={styles.facts2}>
        <dt>{t('settings.dev.repo.slug')}</dt>
        <dd className={styles.mono}>{repo.slug}</dd>
        <dt>{t('settings.dev.repo.path')}</dt>
        <dd className={styles.mono}>{repo.path}</dd>
        {repo.branch === undefined ? null : (
          <>
            <dt>{t('settings.dev.repo.branch')}</dt>
            <dd className={styles.mono}>{repo.branch}</dd>
          </>
        )}
      </dl>
    );

  return (
    <Row title={t('settings.dev.repo.title')} desc={<span id={descId}>{t('settings.dev.repo.desc')}</span>}>
      {pending === undefined ? (
        <>
          {current}
          {repo !== null ? (
            <p className={styles.rowDesc}>
              {t(
                view.watching
                  ? 'settings.dev.repo.state.watching'
                  : view.ci
                    ? 'settings.dev.repo.state.idle'
                    : 'settings.dev.repo.state.ciOff',
              )}
            </p>
          ) : null}
          <div className={styles.actions}>
            <button
              ref={pickRef}
              type="button"
              className={styles.button}
              data-pick-repo=""
              aria-describedby={descId}
              aria-disabled={busy}
              onClick={pick}
            >
              {t('settings.dev.repo.pick')}
            </button>
            {repo === null ? null : (
              <button type="button" className={styles.button} aria-disabled={busy} onClick={clear}>
                {t('settings.dev.repo.clear')}
              </button>
            )}
          </div>
        </>
      ) : (
        <div className={styles.box} role="group" aria-labelledby={confirmTitleId}>
          <h4 id={confirmTitleId} ref={confirmTitleRef} className={styles.boxTitle} tabIndex={-1}>
            {t('settings.dev.repo.confirm.title')}
          </h4>
          <p className={styles.repoSlug}>{pending.slug}</p>
          <p className={cx(styles.mono, styles.fixed)}>{pending.path}</p>
          <p className={styles.boxBody}>{t('settings.dev.repo.confirm.body')}</p>
          <div className={styles.actions}>
            <button type="button" className={shared.primary} aria-disabled={busy} onClick={accept}>
              {t('settings.dev.repo.confirm.yes')}
            </button>
            <button
              type="button"
              className={styles.button}
              aria-disabled={busy}
              onClick={() => {
                // The confirm is in flight: its answer closes the step.
                if (busy) return;
                closeConfirm(undefined);
              }}
            >
              {t('settings.cancel')}
            </button>
          </div>
        </div>
      )}
      {/* «перевіряю…» while a pick or a confirm runs: its own polite line, the button keeps its name. */}
      <p role="status" className={styles.rowDesc}>
        {busy ? t('settings.dev.repo.picking') : null}
      </p>
      <NoteLine note={note} t={t} />
      {/* The watcher's issue (pushed by main): always in the tree, so a new one is announced; shown only while there is
          a repo and the watcher is on (main clears it on a restart, M4-24). */}
      <NoteLine
        note={repo !== null && view.ci && view.issue !== null ? { key: CODE_KEYS[view.issue], tone: 'bad' } : undefined}
        t={t}
      />
    </Row>
  );
}

function GhRow({ view, settings, t }: { readonly view: DevView; readonly settings: Settings; readonly t: Translate }) {
  const [busy, run] = useBusy();
  const [note, setNote] = useState<Note>();
  const cmd = (text: string): ReactNode => <code className={styles.mono}>{text}</code>;
  let state: ReactNode;
  switch (view.gh) {
    case 'ok':
      state = (
        <p className={cx(styles.keyState, styles.keySaved)}>
          <span aria-hidden="true">✓ </span>
          {t('settings.dev.gh.ok')}
        </p>
      );
      break;
    case 'not-installed':
      state = (
        <>
          <p className={styles.ghBad}>{t('settings.dev.gh.not-installed')}</p>
          <p className={styles.rowDesc}>
            {withSlots(t, 'settings.dev.gh.installHint', { url: cmd('cli.github.com') })}
          </p>
        </>
      );
      break;
    case 'not-authed':
      state = (
        <>
          <p className={styles.ghBad}>{t('settings.dev.gh.not-authed')}</p>
          <p className={styles.rowDesc}>
            {withSlots(t, 'settings.dev.gh.authHint', { cmd: cmd('gh auth login'), env: cmd('GH_TOKEN') })}
          </p>
        </>
      );
      break;
    case 'unknown':
      state = <p className={styles.keyState}>{t('settings.dev.gh.unknown')}</p>;
      break;
  }
  return (
    <Row title={t('settings.dev.gh.title')} desc={t('settings.dev.gh.desc')}>
      {state}
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.button}
          aria-disabled={busy}
          onClick={() => {
            run(async () => {
              setNote(undefined);
              const outcome = await settings.actions.checkGh();
              if (outcome !== 'ok') setNote(failureNote(outcome));
            });
          }}
        >
          {busy ? t('settings.test.running') : t('settings.dev.gh.check')}
        </button>
      </div>
      <NoteLine note={note} t={t} />
    </Row>
  );
}

function HandoffsRow({
  view,
  settings,
  locale,
  t,
  confirm,
}: {
  readonly view: DevView;
  readonly settings: Settings;
  readonly locale: Locale;
  readonly t: Translate;
  readonly confirm: (request: ConfirmRequest) => void;
}) {
  const [note, setNote] = useState<Note>();
  const listRef = useRef<HTMLUListElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const { handoffs } = view;
  const withdraw = (index: number, id: number, title: string): void => {
    confirm({
      title: 'settings.dev.handoffs.confirm.title',
      body: 'settings.dev.handoffs.confirm.body',
      bodyValues: { title },
      confirm: 'settings.dev.handoffs.confirm.confirm',
      onConfirm: async () => {
        const outcome = await settings.actions.withdrawHandoff(id);
        setNote(
          outcome === 'ok'
            ? { key: 'settings.dev.handoffs.withdrawn', tone: 'ok' }
            : outcome === 'gone'
              ? { key: 'settings.dev.handoffs.gone', tone: 'bad' }
              : failureNote(outcome),
        );
      },
      // The row is gone: the next row's «Withdraw» (now at the same place) takes focus, else the title.
      fallbackFocus: () =>
        listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-withdraw]')[index] ?? titleRef.current,
    });
  };
  return (
    <div className={styles.row}>
      <div className={styles.rowText}>
        <h3 id={titleId} ref={titleRef} className={styles.rowTitle} tabIndex={-1}>
          {t('settings.dev.handoffs.title')}
        </h3>
        <p className={styles.rowDesc}>{t('settings.dev.handoffs.desc')}</p>
      </div>
      <div className={styles.rowControl}>
        {handoffs.length === 0 ? (
          <p className={styles.prose}>{t('settings.dev.handoffs.empty')}</p>
        ) : (
          <>
            <p className={styles.rowDesc}>{t('settings.dev.handoffs.count', { count: handoffs.length })}</p>
            <ul ref={listRef} className={styles.facts} aria-labelledby={titleId}>
              {handoffs.map((item, index) => (
                <HandoffItem
                  key={item.id}
                  title={item.title}
                  when={formatWhen(locale, item.createdAt)}
                  tainted={item.tainted}
                  t={t}
                  onWithdraw={() => {
                    withdraw(index, item.id, item.title);
                  }}
                />
              ))}
            </ul>
          </>
        )}
        <NoteLine note={note} t={t} />
      </div>
    </div>
  );
}

function HandoffItem({
  title,
  when,
  tainted,
  t,
  onWithdraw,
}: {
  readonly title: string;
  readonly when: string;
  readonly tainted: boolean;
  readonly t: Translate;
  readonly onWithdraw: () => void;
}) {
  const titleId = useId();
  return (
    <li className={cx(styles.fact, styles.handoffItem)}>
      <span id={titleId} className={styles.factText}>
        {title}
      </span>
      <span className={styles.statNote}>{t('settings.dev.handoffs.at', { time: when })}</span>
      {tainted ? (
        <span className={cx(styles.tag, styles.tagPricey)} title={t('chat.handoff.taintedHint')}>
          {t('chat.handoff.tainted')}
          {/* `title` only reaches a mouse: screen readers get the explanation as text (M4-24 B2). */}
          <span className={shared.visuallyHidden}> {t('chat.handoff.taintedHint')}</span>
        </span>
      ) : null}
      <span className={styles.factActions}>
        <button
          type="button"
          className={styles.small}
          data-withdraw=""
          aria-label={t('settings.dev.handoffs.withdrawNamed', { title })}
          onClick={onWithdraw}
        >
          {t('settings.dev.handoffs.withdraw')}
        </button>
      </span>
    </li>
  );
}

export function DevSection({
  settings,
  locale,
  t,
  confirm,
}: {
  readonly settings: Settings;
  readonly locale: Locale;
  readonly t: Translate;
  readonly confirm: (request: ConfirmRequest) => void;
}) {
  const dev = useStore(settings.store, (s) => s.dev);
  return (
    <section id="dev" className={styles.section} aria-labelledby={DEV_HEADING_ID}>
      <h2 id={DEV_HEADING_ID} className={styles.subTitle} tabIndex={-1}>
        {t('settings.dev.title')}
      </h2>
      <p className={styles.intro}>{t('settings.dev.intro')}</p>
      {dev.kind === 'loading' ? <p className={styles.prose}>{t('settings.loading')}</p> : null}
      {dev.kind === 'failed' ? (
        <p role="alert" className={styles.prose}>
          {t('settings.dev.loadFailed')}
        </p>
      ) : null}
      {dev.kind === 'ready' ? (
        <>
          {FEATURES.map((feature) => (
            <FeatureRow key={feature} feature={feature} on={dev.view[feature]} settings={settings} t={t} />
          ))}
          {dev.view.hooks || dev.view.mcp ? (
            <ClaudeCodeRow view={dev.view} settings={settings} locale={locale} t={t} confirm={confirm} />
          ) : null}
          <ServerRow view={dev.view} settings={settings} t={t} />
          {dev.view.hooks || dev.view.mcp ? (
            <ManualSetup view={dev.view} settings={settings} t={t} confirm={confirm} />
          ) : null}
          <RepoRow view={dev.view} settings={settings} t={t} />
          <GhRow view={dev.view} settings={settings} t={t} />
          <Row title={t('settings.dev.lastEvent.title')}>
            <p className={styles.prose}>
              {dev.view.lastEventAt === null
                ? t('settings.dev.lastEvent.none')
                : t('settings.dev.lastEvent.at', { time: formatWhen(locale, dev.view.lastEventAt) })}
            </p>
          </Row>
          <HandoffsRow view={dev.view} settings={settings} locale={locale} t={t} confirm={confirm} />
        </>
      ) : null}
    </section>
  );
}
