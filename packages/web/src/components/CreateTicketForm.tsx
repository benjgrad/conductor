import {
  AGENT_RUNTIME_LABELS,
  CONDUCTOR_WORKFLOW_ID,
  type AgentRuntime,
  DEFAULT_TICKET_PRIORITY,
  TICKET_KINDS,
  TICKET_SIZES,
  TicketSizeSchema,
  type MachineRow,
  type RepoSuggestion,
  type TicketKind,
  type TicketSize,
  type WorkflowFeature,
} from '@conductor/shared';
import { X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { errorMessage, type ApiClient } from '../api/client.js';
import { basesAvailable, webWorkflowFeatures } from '../workflow/features.js';
import { AttachmentPicker, useAttachmentUploads } from './AttachmentPicker.js';
import { BaseField, type BaseChoice } from './BaseField.js';
import {
  priorityChoices,
  priorityLabel,
  TICKET_KIND_LABELS,
  TICKET_SIZE_LABELS,
} from './format.js';
import { RepoCombobox } from './RepoCombobox.js';
import type { RichEditorHandle } from './ticket-editor/RichTicketEditor.js';
import { TicketBodyField } from './ticket-editor/TicketBodyField.js';
import { stripPlaceholders, TICKET_TEMPLATE } from './ticket-editor/template.js';
import { useWorkflowBases } from './useWorkflowBases.js';

interface CreateTicketFormProps {
  api: ApiClient;
  onCreated?: () => void;
  /**
   * Closes the sheet: its Close button, Escape and (on desktop) a click on the backdrop. With
   * unsaved input the sheet asks first (UXR-41 FR-4).
   */
  onClose: () => void;
  /** ADR-0039: which workflow features are on (the Base control while `bases` is off). */
  features?: readonly WorkflowFeature[];
}

/**
 * 11-web-ui §Create ticket: the "New ticket" sheet, a modal dialog with a heading, Close and a
 * sticky Create ticket footer that says what's missing. Full-screen on a phone; a centred modal
 * over a backdrop on desktop (UXR-41). Same DOM at every width, the CSS lays it out.
 *
 * POST /api/tickets, always on the one `conductor` workflow (ADR-0010). Work or Personal is
 * required (ADR-0011: transitions filter on it; no triage until M4). The new card arrives on the
 * board stream (card.upserted), not from here.
 */
export function CreateTicketForm({
  api,
  onCreated,
  onClose,
  features = webWorkflowFeatures(),
}: CreateTicketFormProps) {
  const [title, setTitle] = useState('');
  // UX-3: markdown from the requirements template; untouched placeholders are dropped on submit.
  const [body, setBody] = useState(TICKET_TEMPLATE);
  const [bodyKey, setBodyKey] = useState(0);
  const bodyEditor = useRef<RichEditorHandle | null>(null);
  // Starts on the account's top repo (GET /api/repos) unless the user typed one first.
  const [repo, setRepo] = useState('');
  const repoTouched = useRef(false);
  const [repos, setRepos] = useState<RepoSuggestion[]>([]);
  const [reposKey, setReposKey] = useState(0);
  const [priority, setPriority] = useState(DEFAULT_TICKET_PRIORITY);
  const [kind, setKind] = useState<TicketKind | null>(null);
  const [size, setSize] = useState<TicketSize | null>(null);
  // 06 §Backlog: create it in the Backlog, where no agent picks it up yet.
  const [backlog, setBacklog] = useState(false);
  // The machines that may work on it (`machines`); none checked = any machine with the repo.
  const [machines, setMachines] = useState<MachineRow[]>([]);
  const [machineIds, setMachineIds] = useState<string[]>([]);
  // ADR-0051: pin its agent to Claude or Codex; null = the machine's default.
  const [agentRuntime, setAgentRuntime] = useState<AgentRuntime | null>(null);
  const anyCodex = machines.some((m) => m.agent_runtimes.includes('codex'));
  // ADR-0039: the ticket's own base; null = its kind's default.
  const [base, setBase] = useState<BaseChoice>({ value: null, valid: true });
  const [baseKey, setBaseKey] = useState(0);
  const workflowBases = useWorkflowBases(api, CONDUCTOR_WORKFLOW_ID);
  const sendBase = basesAvailable(features) ? base : { value: null, valid: true };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 06 §Attachments: uploaded as they are picked, linked when the ticket is created.
  const uploads = useAttachmentUploads(api);
  const headingId = useId();
  const hintId = useId();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  // FR-4: closing with unsaved input asks first, inline (no browser dialogs, as draft-guard.tsx).
  const [confirming, setConfirming] = useState(false);

  // Best effort: without the list the field is plain free text.
  useEffect(() => {
    let cancelled = false;
    api.listRepos().then(
      (list) => {
        if (cancelled) return;
        setRepos(list);
        if (!repoTouched.current) setRepo(list[0]?.repo ?? '');
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [api, reposKey]);

  // Best effort, as the repo list: without it there is no machine picker (any machine).
  useEffect(() => {
    let cancelled = false;
    api.listMachines().then(
      (rows) => {
        if (!cancelled) setMachines(rows.filter((r) => r.revoked_at === null));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [api]);

  // The dialog takes focus when it opens (not the title field: that would pop the keyboard up).
  useEffect(() => {
    sheetRef.current?.focus();
  }, []);

  /** Title, body text beyond the template, or attachments: what closing would lose. */
  function isDirty(): boolean {
    if (title.trim() !== '') return true;
    // The rich editor exports on a debounce: take its latest text. An untouched template strips
    // to nothing (BlockNote may normalise it, so don't compare with TICKET_TEMPLATE).
    const markdown = bodyEditor.current?.flush() ?? body;
    if (stripPlaceholders(markdown).trim() !== '') return true;
    return uploads.ids.length > 0 || uploads.uploading;
  }

  function requestClose() {
    if (isDirty()) setConfirming(true);
    else onClose();
  }

  // The window listener always calls the latest render's handler (no stale state).
  const onEscape = useRef<() => void>(() => undefined);
  useEffect(() => {
    onEscape.current = () => {
      if (confirming) setConfirming(false);
      else requestClose();
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The repo list's Escape closes the list only.
      if (e.key === 'Escape' && !e.defaultPrevented) onEscape.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (kind === null) return;
    // The rich editor exports on a debounce: take its latest text now, so a click that doesn't
    // move focus can't submit stale markdown.
    const markdown = bodyEditor.current?.flush() ?? body;
    setBusy(true);
    setError(null);
    try {
      await api.createTicket({
        title: title.trim(),
        body: stripPlaceholders(markdown),
        repo: repo.trim(),
        // ADR-0010: one workflow, so no picker. The server defaults workflow_id to it; sending it
        // explicitly also works with a server (and shared contract) where the field is required.
        workflow_id: CONDUCTOR_WORKFLOW_ID,
        priority,
        // Always sent: the shared contract makes it required once M1b-T04 merges.
        kind,
        ...(size !== null ? { size } : {}),
        ...(sendBase.value !== null ? { base: sendBase.value } : {}),
        ...(uploads.ids.length > 0 ? { attachment_ids: uploads.ids } : {}),
        ...(backlog ? { backlog: true } : {}),
        ...(machineIds.length > 0 ? { machines: machineIds } : {}),
        ...(agentRuntime !== null ? { agent_runtime: agentRuntime } : {}),
      });
      uploads.reset();
      setTitle('');
      setBody(TICKET_TEMPLATE);
      setBodyKey((k) => k + 1);
      setKind(null);
      setSize(null);
      setBacklog(false);
      setMachineIds([]);
      setAgentRuntime(null);
      setBase({ value: null, valid: true });
      setBaseKey((k) => k + 1);
      // The repo stays chosen; its ranking changed.
      repoTouched.current = true;
      setReposKey((k) => k + 1);
      onCreated?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const valid =
    title.trim() !== '' &&
    repo.trim() !== '' &&
    kind !== null &&
    sendBase.valid &&
    !uploads.uploading;
  const missing = [
    title.trim() === '' && 'a title',
    repo.trim() === '' && 'a repo',
    kind === null && 'Work or Personal',
    !sendBase.valid && 'a valid base',
    uploads.uploading && 'the uploads to finish',
  ].filter((m): m is string => m !== false);
  const form = (
    <form className="create-ticket" aria-label="Create ticket" onSubmit={(e) => void onSubmit(e)}>
      <label className="field-title">
        Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} required />
      </label>
      <RepoCombobox
        value={repo}
        onChange={(r) => {
          repoTouched.current = true;
          setRepo(r);
        }}
        suggestions={repos}
      />
      <label>
        Priority
        <select value={priority} onChange={(e) => setPriority(Number(e.target.value))}>
          {priorityChoices().map((p) => (
            <option key={p} value={p}>
              {priorityLabel(p)}
            </option>
          ))}
        </select>
      </label>
      <label title="L: the planner splits it into follow-up tickets">
        Size
        <select
          value={size ?? ''}
          onChange={(e) => {
            const parsed = TicketSizeSchema.safeParse(e.target.value);
            setSize(parsed.success ? parsed.data : null);
          }}
        >
          <option value="">—</option>
          {TICKET_SIZES.map((s) => (
            <option key={s} value={s}>
              {s} · {TICKET_SIZE_LABELS[s]}
            </option>
          ))}
        </select>
      </label>
      <fieldset className="kind-choice" aria-required="true">
        <legend>Kind</legend>
        {TICKET_KINDS.map((k) => (
          <label key={k}>
            <input
              type="radio"
              name="ticket-kind"
              value={k}
              checked={kind === k}
              onChange={() => setKind(k)}
              required
            />
            {TICKET_KIND_LABELS[k]}
          </label>
        ))}
      </fieldset>
      <BaseField
        key={baseKey}
        value={base.value}
        onChange={setBase}
        workflow={workflowBases}
        kind={kind}
        features={features}
      />
      <div className="wide" onPasteCapture={uploads.onPaste}>
        <TicketBodyField
          value={body}
          onChange={setBody}
          resetKey={bodyKey}
          editorHandle={bodyEditor}
        />
      </div>
      <div className="wide">
        <AttachmentPicker api={api} uploads={uploads} />
      </div>
      {machines.length > 1 && (
        <details className="wide machine-choice" open={machineIds.length > 0}>
          <summary>
            Machines:{' '}
            {machineIds.length === 0
              ? 'any'
              : machines
                  .filter((m) => machineIds.includes(m.id))
                  .map((m) => m.name || m.hostname)
                  .join(', ')}
          </summary>
          <fieldset>
            <legend>Only these machines may work on it</legend>
            <p className="muted">None checked: any machine with the repo.</p>
            {machines.map((m) => (
              <label key={m.id}>
                <input
                  type="checkbox"
                  checked={machineIds.includes(m.id)}
                  onChange={(e) =>
                    setMachineIds((ids) =>
                      e.target.checked ? [...ids, m.id] : ids.filter((x) => x !== m.id),
                    )
                  }
                />
                {m.name || m.hostname} <span className="muted">({m.status})</span>
              </label>
            ))}
          </fieldset>
        </details>
      )}
      {(anyCodex || agentRuntime !== null) && (
        <label>
          Agent
          <select
            value={agentRuntime ?? 'default'}
            onChange={(e) =>
              setAgentRuntime(
                e.target.value === 'default' ? null : (e.target.value as AgentRuntime),
              )
            }
          >
            <option value="default">Machine default</option>
            <option value="claude">{AGENT_RUNTIME_LABELS.claude}</option>
            <option value="codex">{AGENT_RUNTIME_LABELS.codex}</option>
          </select>
        </label>
      )}
      <label className="wide checkbox-field">
        <input type="checkbox" checked={backlog} onChange={(e) => setBacklog(e.target.checked)} />
        Put in backlog (no agent picks it up until you move it to the queue)
      </label>
      <div className="form-actions">
        {confirming ? (
          <div className="sheet-confirm" role="alertdialog" aria-label="Discard this ticket?">
            <span>Discard this ticket? What you've written will be lost.</span>
            <button type="button" className="danger" onClick={onClose}>
              Discard
            </button>
            <button type="button" onClick={() => setConfirming(false)} autoFocus>
              Keep editing
            </button>
          </div>
        ) : (
          <>
            <button
              type="submit"
              className="primary"
              disabled={busy || !valid}
              {...(!valid ? { 'aria-describedby': hintId } : {})}
            >
              Create ticket
            </button>
            {!valid && (
              <span id={hintId} className="form-hint muted">
                Still needed: {missing.join(', ')}
              </span>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </div>
    </form>
  );
  return (
    <div
      className="sheet-backdrop"
      // mousedown on the backdrop itself: a text selection dragged out of the sheet doesn't close it.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        ref={sheetRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
      >
        <header className="sheet-head">
          <h2 id={headingId}>New ticket</h2>
          <button type="button" className="sheet-close" onClick={requestClose} aria-label="Close">
            <X size={20} aria-hidden="true" />
          </button>
        </header>
        {form}
      </div>
    </div>
  );
}
