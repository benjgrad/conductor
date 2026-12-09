// The Messages composer: answers an open input request, else messages the running agent
// (ADR-0007), else reopens a finished ticket with the same agent (ADR-0008), else is disabled
// with the reason. A `/` at the start opens the slash menu. 06 §Attachments (chat): images and
// videos can go with the text (the paperclip, a paste or a drop); they become the ticket's.
import {
  ATTACHMENT_ACCEPT,
  gateStepSource,
  isAgentRequest,
  type SessionDetail,
} from '@conductor/shared';
import { OctagonX, Paperclip } from 'lucide-react';
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { errorMessage, type ApiClient } from '../api/client.js';
import { AttachmentUploadList, useAttachmentUploads } from './AttachmentPicker.js';
import { displayState } from '../workflow/review.js';
import { isConductorStep } from './ConductorChecks.js';
import { PresetChips } from './PresetChips.js';
import { TERMINAL_STATUSES } from './format.js';
import { detailRequestTone, reviewPresets, type RequestTone } from './request-preview.js';
import { useMediaQuery } from './useMediaQuery.js';
import {
  availableCommands,
  CONDUCTOR_COMMANDS,
  CLAUDE_COMMANDS,
  filterCommands,
  isConductorCommand,
  parseSlash,
  slashQuery,
  type SlashCommand,
} from './slash-commands.js';

export type ComposerMode =
  | { mode: 'answer' }
  /**
   * `resumes`: no agent runs; the message ends the gate step and resumes it. `wait`: the step
   * waits on the PR's checks (or behind other tickets); `checks`: conductor is running its checks
   * or review, which the message stops (ADR-0044).
   */
  | { mode: 'message'; resumes?: 'wait' | 'checks' }
  | { mode: 'reopen' }
  | { mode: 'off'; reason: string };

/** What the composer can do for this session right now. */
export function composerMode(detail: SessionDetail): ComposerMode {
  const { card } = detail;
  if (detail.pending_input) return { mode: 'answer' };
  // The source state of a gate step comes from its label: a card waiting only on approvals shows
  // in Waiting external, not its source column.
  const source =
    (card.workflow_state !== null ? gateStepSource(card.workflow_state) : null) ?? card.column;
  const fromAgent = detail.workflow.states[source]?.type === 'agent';
  const status = card.status;
  // UX-6 FR-5: conductor runs the step's checks, review or actions; the agent has exited.
  if (isConductorStep(card)) {
    const phase = card.checking?.phase;
    // ADR-0044: a message stops the checks or the review and the agent resumes with it.
    if (fromAgent && (phase === 'checks' || phase === 'review')) {
      return { mode: 'message', resumes: 'checks' };
    }
    return {
      mode: 'off',
      reason:
        phase === 'actions'
          ? 'Conductor is opening the PR; the agent resumes (or the ticket moves on) in a moment.'
          : 'Conductor is running checks; the agent resumes (or the PR opens) when they finish.',
    };
  }
  if (status === null || status === 'queued' || status === 'assigned') {
    return { mode: 'off', reason: 'Queued — the agent hasn’t started' };
  }
  // ADR-0008: a done or failed session reopens the ticket (lost ones can't: their machine is gone).
  if (status === 'done' || status === 'failed') return { mode: 'reopen' };
  if (TERMINAL_STATUSES.has(status)) return { mode: 'off', reason: 'Session finished' };
  // A move step waiting on its conditions (the PR's checks or approvals), or held behind other
  // tickets (ADR-0037 P4), out of an agent state: a message ends the wait and the agent resumes
  // with it.
  if (
    status === 'waiting_external' &&
    (card.checking?.phase === 'conditions' || card.checking?.phase === 'held') &&
    fromAgent
  ) {
    return { mode: 'message', resumes: 'wait' };
  }
  if (status === 'waiting_external') {
    return { mode: 'off', reason: 'Waiting on an external event — no agent running' };
  }
  if (status === 'running') {
    const state = card.workflow_state ? detail.workflow.states[card.workflow_state] : undefined;
    if (state?.type === 'agent') return { mode: 'message' };
    return {
      mode: 'off',
      reason: `No agent in this step: ${
        card.workflow_state ? displayState(card.workflow_state, detail.workflow) : 'it'
      } runs a ${state?.type ?? 'step'}`,
    };
  }
  return { mode: 'off', reason: 'Waiting for input' };
}

/**
 * UXR-36 (FR-3): the composer's placeholder for the open request's kind. Disabled: empty (the
 * reason is shown once, under the box). The Enter / Shift+Enter hint is a line of its own.
 */
export function composerPlaceholder(
  m: ComposerMode,
  ctx: { tone: RequestTone | null; agent: string; fromAgent: boolean },
): string {
  switch (m.mode) {
    case 'off':
      return '';
    case 'reopen':
      return `Ask ${ctx.agent} to change something…`;
    case 'message':
      return `Message ${ctx.agent}… (/ for commands)`;
    case 'answer':
      if (ctx.tone === 'review') return `Ask ${ctx.agent} for changes…`;
      if (ctx.tone === 'failure' && !ctx.fromAgent) return 'Tell Conductor what to do…';
      return `Answer ${ctx.agent}…`;
  }
}

/** FR-3: the keyboard hint, only where there is a keyboard and a mouse. */
export const FINE_POINTER_QUERY = '(pointer: fine)';
export const COMPOSER_HINT = 'Enter to send · Shift+Enter for a new line';
/** ADR-0049: the hint while an agent is working, with the "Interrupt & send" shortcut. */
export const COMPOSER_HINT_INTERRUPT = `${COMPOSER_HINT} · Ctrl+Shift+Enter to interrupt & send`;
export const INTERRUPT_TITLE = 'Interrupt & send: stop what the agent is running and send this now';

/** Textarea grows to about this many lines, then scrolls. */
const MAX_LINES = 6;

interface ComposerProps {
  api: ApiClient;
  detail: SessionDetail;
  agentName: string;
  onDone: () => void;
  onShowDetails: () => void;
  /** ADR-0008: the ticket was reopened; show the new session. */
  onReopened?: (sessionId: string) => void;
}

export function Composer({
  api,
  detail,
  agentName,
  onDone,
  onShowDetails,
  onReopened,
}: ComposerProps) {
  const sessionId = detail.card.session_id;
  const request = detail.pending_input;
  const m = composerMode(detail);
  /** ADR-0049: an agent is working in its own state (not conductor's step), so it can be stopped. */
  const canInterrupt = m.mode === 'message' && m.resumes === undefined;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const inflight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [help, setHelp] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploads = useAttachmentUploads(api);
  const [dragOver, setDragOver] = useState(false);
  const ids = useId();
  const listId = `${ids}-slash`;
  const inputId = `${ids}-input`;
  const reasonId = `${ids}-reason`;
  const finePointer = useMediaQuery(FINE_POINTER_QUERY);

  const status = detail.card.status;
  const commands = availableCommands({
    canMessage: m.mode === 'message',
    canCancel: sessionId !== null && status !== null && !TERMINAL_STATUSES.has(status),
    // ADR-0011: /retry (like the quick actions) only on old versions, which have no buttons.
    canRetry:
      request !== null &&
      !isAgentRequest(request.kind) &&
      detail.card.human_transitions.length === 0,
  });
  const query = slashQuery(text);
  const items = query === null || dismissed ? [] : filterCommands(commands, query);
  const menuOpen = items.length > 0 && m.mode !== 'off';
  const activeIndex = Math.min(active, Math.max(0, items.length - 1));

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || el.scrollHeight === 0) return; // jsdom: no layout
    el.style.height = 'auto';
    const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 20;
    el.style.height = `${Math.min(el.scrollHeight, line * MAX_LINES + 16)}px`;
  }, [text]);

  function change(next: string) {
    setText(next);
    setDismissed(false);
    setActive(0);
  }

  async function call(fn: () => Promise<unknown>, clear = true) {
    // A ref, not `busy`: two Enters before a re-render must still send once.
    if (inflight.current) return;
    inflight.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (clear) {
        setText('');
        // Sent: the uploads are the ticket's now.
        uploads.reset();
      }
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  }

  function deliver(body: string, interrupt = false) {
    if (sessionId === null) return;
    const files = uploads.ids.length > 0 ? { attachment_ids: uploads.ids } : {};
    if (request) {
      void call(() =>
        api.answer(sessionId, { input_request_id: request.id, answer: body, ...files }),
      );
    } else if (m.mode === 'message') {
      // ADR-0049: "Interrupt & send" stops the agent's running tool first.
      const stop = interrupt ? { interrupt: true } : {};
      void call(() => api.sendMessage(sessionId, { text: body, ...files, ...stop }));
    } else if (m.mode === 'reopen') {
      void call(async () => {
        const res = await api.reopen(sessionId, { text: body, ...files });
        onReopened?.(res.session_id);
      });
    }
  }

  function runCommand(cmd: SlashCommand, rest = '') {
    setError(null);
    setDismissed(true);
    if (cmd.kind === 'claude') {
      deliver(rest ? `/${cmd.name} ${rest}` : `/${cmd.name}`);
      return;
    }
    switch (cmd.name) {
      case 'cancel':
        setText('');
        setHelp(false);
        setConfirmCancel(true);
        return;
      case 'retry':
        if (sessionId !== null && request) {
          // No goto: input.provided returns to return_to, else the workflow start (U-037).
          void call(() => api.answer(sessionId, { input_request_id: request.id, answer: 'retry' }));
        }
        return;
      case 'details':
        setText('');
        onShowDetails();
        return;
      case 'help':
        setText('');
        setConfirmCancel(false);
        setHelp(true);
        return;
    }
  }

  /** `interrupt` (ADR-0049): only for a message to a working agent; a slash command never is. */
  function submit(interrupt = false) {
    if (busy || m.mode === 'off') return;
    if (menuOpen) {
      runCommand(items[activeIndex]!);
      return;
    }
    if (uploads.uploading) return;
    const body = text.trim();
    const withFiles = uploads.ids.length > 0;
    if (body === '' && !withFiles) return;
    const slash = parseSlash(body);
    if (slash && withFiles) {
      setError(`Remove the attachments to run /${slash.name}`);
      return;
    }
    if (slash && isConductorCommand(slash.name)) {
      const cmd = commands.find((c) => c.name === slash.name);
      if (cmd) runCommand(cmd, slash.rest);
      else setError(`/${slash.name} isn’t available right now`);
      return;
    }
    deliver(body, interrupt && canInterrupt);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (menuOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setActive((activeIndex + step + items.length) % items.length);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissed(true);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const cmd = items[activeIndex]!;
        // Claude Code commands may take arguments: complete the name. Ours just run.
        if (cmd.kind === 'claude') change(`/${cmd.name} `);
        else runCommand(cmd);
        return;
      }
    }
    if (e.key === 'Escape' && (help || confirmCancel)) {
      setHelp(false);
      setConfirmCancel(false);
      return;
    }
    // ADR-0049: Ctrl/Cmd+Shift+Enter is "Interrupt & send" (a new line otherwise needs Shift only).
    if (e.key === 'Enter' && e.shiftKey && (e.ctrlKey || e.metaKey) && canInterrupt) {
      e.preventDefault();
      submit(true);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  const answering = m.mode === 'answer';
  const reopening = m.mode === 'reopen';
  const label = answering ? 'Answer' : reopening ? 'Reopen with a message' : 'Message';
  const placeholder = composerPlaceholder(m, {
    tone: detailRequestTone(detail),
    agent: agentName,
    fromAgent: request !== null && isAgentRequest(request.kind),
  });
  const hint = finePointer && (answering || m.mode === 'message');
  const canAttach = m.mode !== 'off';
  const ready = !uploads.uploading && (text.trim() !== '' || uploads.ids.length > 0);
  const onDrop = (e: DragEvent) => {
    setDragOver(false);
    if (!canAttach || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    uploads.add(e.dataTransfer.files);
  };
  // ADR-0037 P5: answering a review, the text button's saved instructions fill the box.
  const presets = answering ? reviewPresets(detail) : undefined;

  return (
    <div className="composer">
      {confirmCancel && sessionId !== null && (
        <div className="composer-note confirm" role="group" aria-label="Confirm cancel">
          <span>Cancel this session? The agent stops and the card moves to Failed.</span>
          <span className="confirm-buttons">
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() =>
                void call(async () => {
                  await api.cancel(sessionId, { reason: 'cancelled from UI' });
                  setConfirmCancel(false);
                })
              }
            >
              Cancel session
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmCancel(false)}>
              Keep running
            </button>
          </span>
        </div>
      )}
      {help && (
        <div className="composer-note help" role="region" aria-label="Commands">
          <div className="help-head">
            <strong>Commands</strong>
            <button
              type="button"
              className="link"
              aria-label="Close commands"
              onClick={() => setHelp(false)}
            >
              ×
            </button>
          </div>
          <ul>
            {[...CONDUCTOR_COMMANDS, ...CLAUDE_COMMANDS].map((c) => (
              <li key={c.name}>
                <code>/{c.name}</code> {c.description}
                {c.kind === 'claude' && <span className="slash-tag">sent to Claude</span>}
              </li>
            ))}
          </ul>
          <p className="muted">Any other /command is sent to Claude as typed.</p>
          <p className="muted">
            On a finished session, type what to change and press <strong>Reopen</strong>: the same
            agent picks the ticket up again, on the same branch, from the start of the workflow.
          </p>
        </div>
      )}
      {menuOpen && (
        <ul className="slash-menu" role="listbox" id={listId} aria-label="Slash commands">
          {items.map((c, i) => (
            <li
              key={c.name}
              id={`${listId}-${c.name}`}
              role="option"
              aria-selected={i === activeIndex}
              className={i === activeIndex ? 'active' : undefined}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runCommand(c)}
            >
              <span className="slash-name">/{c.name}</span>
              <span className="slash-desc">{c.description}</span>
              {c.kind === 'claude' && <span className="slash-tag">sent to Claude</span>}
            </li>
          ))}
        </ul>
      )}
      <PresetChips
        presets={presets}
        disabled={busy}
        onPick={(t) => {
          change(t);
          box.current?.focus();
        }}
      />
      {canAttach && (
        <AttachmentUploadList api={api} uploads={uploads} label="Attachments to send" compact />
      )}
      <div
        className={`composer-box${m.mode === 'off' ? ' off' : ''}${dragOver ? ' drag-over' : ''}`}
        onDragOver={(e) => {
          if (!canAttach) return;
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
      >
        {canAttach && (
          <>
            <button
              type="button"
              className="composer-attach"
              aria-label="Attach images, videos, models or files"
              title="Attach images, videos, models or files"
              disabled={busy}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip size={18} aria-hidden="true" />
            </button>
            <input
              ref={fileInput}
              type="file"
              accept={ATTACHMENT_ACCEPT}
              multiple
              hidden
              aria-label="Attach files to the message"
              onChange={(e) => {
                if (e.target.files) uploads.add(e.target.files);
                e.target.value = '';
              }}
            />
          </>
        )}
        <label htmlFor={inputId} className="visually-hidden">
          {label}
        </label>
        <textarea
          ref={box}
          id={inputId}
          rows={1}
          value={text}
          placeholder={placeholder}
          disabled={m.mode === 'off'}
          aria-describedby={m.mode === 'off' ? reasonId : undefined}
          onChange={(e) => change(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={canAttach ? uploads.onPaste : undefined}
          role="combobox"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={menuOpen ? `${listId}-${items[activeIndex]!.name}` : undefined}
        />
        {canInterrupt && (
          <button
            type="button"
            className="interrupt"
            aria-label="Interrupt & send"
            title={INTERRUPT_TITLE}
            disabled={busy || !ready || parseSlash(text.trim()) !== null}
            onClick={() => submit(true)}
          >
            <OctagonX size={18} aria-hidden="true" />
          </button>
        )}
        {reopening ? (
          <button
            type="button"
            className="reopen"
            disabled={busy || !ready}
            onClick={() => submit()}
          >
            Reopen
          </button>
        ) : (
          <button
            type="button"
            className="send"
            aria-label={answering ? 'Send answer' : 'Send'}
            title={answering ? 'Send answer' : 'Send'}
            disabled={busy || m.mode === 'off' || !ready}
            onClick={() => submit()}
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path
                d="M8 13V3M3.5 7.5 8 3l4.5 4.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </div>
      {m.mode === 'off' && (
        <p id={reasonId} className="composer-reason muted">
          {m.reason}
        </p>
      )}
      {hint && (
        <p className="composer-hint muted">
          {canInterrupt ? COMPOSER_HINT_INTERRUPT : COMPOSER_HINT}
        </p>
      )}
      {m.mode === 'message' && m.resumes === 'wait' && (
        <p className="composer-reason muted">
          Conductor is waiting on the PR’s checks. A message stops the wait: {agentName} picks the
          ticket back up with it, then finishes the step again.
        </p>
      )}
      {m.mode === 'message' && m.resumes === 'checks' && (
        <p className="composer-reason muted">
          Conductor is running checks. A message stops them: {agentName} picks the ticket back up
          with it, then finishes the step again (the checks run again).
        </p>
      )}
      {error && (
        <p role="alert" className="error composer-error">
          {error}
        </p>
      )}
    </div>
  );
}
