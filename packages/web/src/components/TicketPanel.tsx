// The panel for a card with no session yet (Queued): the ticket itself, readable in any column,
// and editable where the column allows it (`ticket_editable`, GET / PATCH /api/tickets/:id).
// A session's panel (DetailPanel) offers the same edit through EditTicket. UXR-86 / UXR-42 /
// UXR-34: a queued ticket can also be cancelled (and reopened), reprioritised, and says why no
// machine has taken it.
import {
  baseLabel,
  TICKET_PRIORITY_MAX,
  TICKET_PRIORITY_MIN,
  type BoardCardRouting,
  type TicketDetail,
} from '@conductor/shared';
import { ArrowLeft, ChevronDown, ChevronUp } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ApiRequestError, errorMessage, type ApiClient } from '../api/client.js';
import { routingSentence } from '../machines/format.js';
import { routeHash } from '../nav.js';
import { FocusToggle } from './FocusToggle.js';
import { AgentAttachments, AttachmentGallery } from './AttachmentGallery.js';
import { splitAttachments, splitHumanByOrigin } from './attachment-groups.js';
import { ago, TICKET_KIND_LABELS } from './format.js';
import { Markdown } from './markdown.js';
import { SkipPermissionsSection } from './SkipPermissions.js';
import { AgentRuntimeSection } from './AgentRuntime.js';
import { TicketEditor } from './TicketEditor.js';
import { useWorkflowBases } from './useWorkflowBases.js';
import { basesAvailable, webWorkflowFeatures } from '../workflow/features.js';

/** GET /api/tickets/:id, again whenever `version` (the card's updated_at) changes. */
export function useTicket(api: ApiClient, ticketId: string, version: string, enabled = true) {
  const [ticket, setTicket] = useState<TicketDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    api.getTicket(ticketId).then(
      (t) => {
        if (cancelled) return;
        setTicket(t);
        setError(null);
      },
      (err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, ticketId, version, enabled, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ticket, error, reload, setTicket };
}

interface TicketPanelProps {
  api: ApiClient;
  ticketId: string;
  /** The card's updated_at on the board: a change refetches the ticket. */
  version: string;
  onClose: () => void;
  /** 11-web-ui §Detail panel: the phone's full-screen panel, with Back to board instead of ×. */
  fullScreen?: boolean;
  /** The card's routing (ADR-0013 §Routing): set while no online machine can take it. */
  routing?: BoardCardRouting | undefined;
  /** UXR-37: focus mode is on. */
  focus?: boolean;
  /** UXR-37: with it, the header has the focus-mode toggle (desktop only). */
  onToggleFocus?: () => void;
}

export function TicketPanel({
  api,
  ticketId,
  version,
  onClose,
  fullScreen = false,
  routing,
  focus = false,
  onToggleFocus,
}: TicketPanelProps) {
  const { ticket, error, reload, setTicket } = useTicket(api, ticketId, version);
  const [editing, setEditing] = useState(false);

  return (
    <aside className={`detail${fullScreen ? ' full-screen' : ''}`} aria-label="Ticket detail">
      <header className="detail-head">
        {fullScreen && (
          <button type="button" className="back" onClick={onClose} aria-label="Back to board">
            <ArrowLeft size={20} aria-hidden="true" />
          </button>
        )}
        <div className="head-text">
          <h2>{ticket?.title ?? 'Loading…'}</h2>
          {ticket && (
            <div className="head-sub">
              <span className="chip status">{ticket.column_title}</span>
            </div>
          )}
        </div>
        {onToggleFocus && <FocusToggle focus={focus} onToggle={onToggleFocus} />}
        {!fullScreen && (
          <button type="button" className="close" onClick={onClose} aria-label="Close detail">
            ×
          </button>
        )}
      </header>
      {error && (
        <p role="alert" className="error detail-error">
          {error}
        </p>
      )}
      <div className="tab-body details-tab ticket-panel">
        {ticket &&
          (editing ? (
            <TicketEditor
              api={api}
              ticket={ticket}
              onSaved={(t) => {
                setTicket(t);
                setEditing(false);
              }}
              onCancel={() => setEditing(false)}
              onReload={() => {
                setEditing(false);
                reload();
              }}
            />
          ) : (
            <TicketView
              api={api}
              ticket={ticket}
              routing={routing}
              onEdit={() => setEditing(true)}
              onChanged={setTicket}
              onReload={reload}
            />
          ))}
      </div>
    </aside>
  );
}

/** The ticket, read-only, with Edit when its column allows it. */
function TicketView({
  api,
  ticket,
  routing,
  onEdit,
  onChanged,
  onReload,
}: {
  api: ApiClient;
  ticket: TicketDetail;
  routing: BoardCardRouting | undefined;
  onEdit: () => void;
  onChanged: (t: TicketDetail) => void;
  onReload: () => void;
}) {
  const queued = ticket.column === 'queued';
  // 06 §Backlog: a backlog ticket hasn't started either: its priority can still change.
  const unstarted = queued || ticket.column === 'backlog';
  const finished = ticket.status === 'done' || ticket.status === 'cancelled';
  // ADR-0039: the base once the feature is on, or whenever the ticket names or resolved one.
  const workflowBases = useWorkflowBases(api, ticket.workflow_id);
  const showBase =
    basesAvailable(webWorkflowFeatures()) || ticket.base != null || ticket.base_ref != null;
  return (
    <>
      {queued && routing && <RoutingNote routing={routing} />}
      <section aria-label="Ticket">
        <dl className="ticket-meta">
          <dt>Repo</dt>
          <dd>
            <code>{ticket.repo}</code>
          </dd>
          {ticket.kind && (
            <>
              <dt>Kind</dt>
              <dd>{TICKET_KIND_LABELS[ticket.kind]}</dd>
            </>
          )}
          {showBase && (
            <>
              <dt>Base</dt>
              <dd>
                {
                  baseLabel(
                    ticket.base ?? null,
                    ticket.base_ref ?? null,
                    workflowBases,
                    ticket.kind ?? null,
                  ).text
                }
              </dd>
            </>
          )}
          <dt>Priority</dt>
          <dd>
            {unstarted && ticket.editable && !finished ? (
              <PriorityStepper
                api={api}
                ticket={ticket}
                onChanged={onChanged}
                onReload={onReload}
              />
            ) : (
              <>P{ticket.priority}</>
            )}
          </dd>
          {ticket.external_ref && (
            <>
              <dt>Reference</dt>
              <dd>{ticket.external_ref}</dd>
            </>
          )}
          <dt>Created</dt>
          <dd>{ago(ticket.created_at)}</dd>
        </dl>
        {ticket.editable ? (
          <button type="button" onClick={onEdit}>
            Edit ticket
          </button>
        ) : (
          <p className="muted">
            The {ticket.column_title} column doesn't allow editing the ticket.
          </p>
        )}
        <TicketLifecycle api={api} ticket={ticket} onDone={onReload} />
      </section>
      {/* FR-4 (UXR-86): an empty description shows nothing. */}
      {ticket.body.trim() && (
        <section aria-label="Description">
          <h3>Description</h3>
          <Markdown text={ticket.body} />
        </section>
      )}
      <TicketAttachmentSections api={api} ticket={ticket} />
      {!finished && <SkipPermissionsSection api={api} ticket={ticket} onChanged={onChanged} />}
      {!finished && <AgentRuntimeSection api={api} ticket={ticket} onChanged={onChanged} />}
    </>
  );
}

/** UXR-34: why no machine has picked the ticket up, in words, with the way to fix it. */
function RoutingNote({ routing }: { routing: BoardCardRouting }) {
  const why = routingSentence(routing);
  return (
    <p className="routing-note" role="status">
      No machine can take this{why === '' ? '.' : `: ${why}.`}{' '}
      <a href={routeHash({ view: 'machines' })}>Machines ›</a>
    </p>
  );
}

/**
 * UXR-42: raise or lower a queued ticket's priority, via PATCH. ADR-0036: P0–P4, the lower number
 * is the more urgent and claimed first, so *Raise* steps toward P0.
 */
function PriorityStepper({
  api,
  ticket,
  onChanged,
  onReload,
}: {
  api: ApiClient;
  ticket: TicketDetail;
  onChanged: (t: TicketDetail) => void;
  onReload: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const step = (delta: number) => {
    setSaving(true);
    setError(null);
    api
      .updateTicket(ticket.id, {
        expected_updated_at: ticket.updated_at,
        priority: ticket.priority + delta,
      })
      .then(onChanged, (err: unknown) => {
        setError(errorMessage(err));
        if (err instanceof ApiRequestError && err.code === 'conflict') onReload();
      })
      .finally(() => setSaving(false));
  };
  return (
    <span className="priority-stepper">
      <span>P{ticket.priority}</span>
      <button
        type="button"
        className="icon"
        aria-label="Raise priority"
        title="Raise priority"
        disabled={saving || ticket.priority <= TICKET_PRIORITY_MIN}
        onClick={() => step(-1)}
      >
        <ChevronUp size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="icon"
        aria-label="Lower priority"
        title="Lower priority"
        disabled={saving || ticket.priority >= TICKET_PRIORITY_MAX}
        onClick={() => step(1)}
      >
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {error && (
        <span role="alert" className="error">
          {error}
        </span>
      )}
    </span>
  );
}

/** UXR-86: Cancel ticket… (a reason, a confirmation) and, once cancelled, Reopen ticket. */
function TicketLifecycle({
  api,
  ticket,
  onDone,
}: {
  api: ApiClient;
  ticket: TicketDetail;
  onDone: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (call: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    call()
      .then(
        () => {
          setConfirming(false);
          setReason('');
          onDone();
        },
        (err: unknown) => setError(errorMessage(err)),
      )
      .finally(() => setBusy(false));
  };
  const errorLine = error && (
    <p role="alert" className="error">
      {error}
    </p>
  );
  if (ticket.status === 'done') return null;
  if (ticket.status === 'cancelled') {
    return (
      <div className="ticket-lifecycle">
        <p className="muted">Cancelled.</p>
        <button
          type="button"
          disabled={busy}
          onClick={() => run(() => api.reopenTicket(ticket.id))}
        >
          Reopen ticket
        </button>
        {errorLine}
      </div>
    );
  }
  if (!confirming) {
    // 06 §Backlog: only a ticket no machine has started moves between Queued and the Backlog.
    const sessionless = ticket.session_id === null;
    return (
      <div className="ticket-lifecycle">
        {ticket.status === 'backlog' && (
          <p className="muted">
            In the backlog: no agent picks it up until you move it to the queue.
          </p>
        )}
        {sessionless && ticket.status === 'ready' && (
          <button
            type="button"
            disabled={busy}
            title="No agent picks it up until you move it back to the queue"
            onClick={() => run(() => api.moveToBacklog(ticket.id))}
          >
            Move to backlog
          </button>
        )}
        {sessionless && ticket.status === 'backlog' && (
          <button
            type="button"
            disabled={busy}
            title="A machine picks it up in queue order"
            onClick={() => run(() => api.moveToQueue(ticket.id))}
          >
            Move to queue
          </button>
        )}
        <button type="button" onClick={() => setConfirming(true)}>
          Cancel ticket…
        </button>
        {errorLine}
      </div>
    );
  }
  const trimmed = reason.trim();
  return (
    <div className="ticket-lifecycle ticket-cancel" role="alertdialog" aria-label="Cancel ticket">
      <p>Cancel this ticket? No machine will pick it up. You can reopen it later.</p>
      <textarea
        aria-label="Reason (optional)"
        placeholder="Reason (optional)"
        maxLength={500}
        rows={2}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <div className="ticket-cancel-actions">
        <button
          type="button"
          className="danger"
          disabled={busy}
          onClick={() => run(() => api.cancelTicket(ticket.id, trimmed ? { reason: trimmed } : {}))}
        >
          Cancel ticket
        </button>
        <button type="button" disabled={busy} onClick={() => setConfirming(false)} autoFocus>
          Keep ticket
        </button>
      </div>
      {errorLine}
    </div>
  );
}

interface EditTicketProps {
  api: ApiClient;
  ticketId: string;
  /** The session's state runs an agent: say that a live agent won't see the edit yet. */
  agentRunning: boolean;
  onSaved: () => void;
  /** The Edit sheet (TicketStrip.tsx): the editor from the start, no button. */
  startOpen?: boolean;
  /** Called after Save or Cancel closes the editor (the sheet closes too). */
  onClose?: () => void;
}

/** A session panel's "Edit ticket" (shown when `SessionDetail.ticket_editable`). */
export function EditTicket({
  api,
  ticketId,
  agentRunning,
  onSaved,
  startOpen = false,
  onClose,
}: EditTicketProps) {
  const [open, setOpen] = useState(startOpen);
  const { ticket, error, reload } = useTicket(api, ticketId, '', open);
  if (!open) {
    return (
      <div className="edit-ticket">
        <button type="button" onClick={() => setOpen(true)}>
          Edit ticket
        </button>
      </div>
    );
  }
  return (
    <section className="edit-ticket" aria-label="Edit ticket">
      {agentRunning && (
        <p className="muted">
          A running agent won't see the change until its next step; send it a message if it needs it
          now.
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {ticket ? (
        <TicketEditor
          key={ticket.updated_at}
          api={api}
          ticket={ticket}
          onSaved={() => {
            setOpen(false);
            onSaved();
            onClose?.();
          }}
          onCancel={() => {
            setOpen(false);
            onClose?.();
          }}
          onReload={reload}
        />
      ) : (
        !error && <p className="muted">Loading the ticket…</p>
      )}
    </section>
  );
}

/**
 * 06 §Attachments: a session panel's view of the ticket's attachments (the session detail doesn't
 * carry them; GET /api/tickets/:id does). Nothing while there are none.
 */
export function TicketAttachments({
  api,
  ticketId,
  version,
  empty,
}: {
  api: ApiClient;
  ticketId: string;
  version: string;
  /** Shown when the ticket has no attachments (else nothing). */
  empty?: string;
}) {
  const { ticket, error } = useTicket(api, ticketId, version);
  if (ticket === null) {
    return error && empty !== undefined ? (
      <p role="alert" className="error">
        {error}
      </p>
    ) : null;
  }
  if ((ticket.attachments ?? []).length === 0) {
    return empty === undefined ? null : <p className="muted">{empty}</p>;
  }
  return (
    <div className="ticket-attachments">
      <TicketAttachmentSections api={api} ticket={ticket} />
    </div>
  );
}

/**
 * ADR-0039: a session panel's "Agent permissions" (the session detail doesn't carry the ticket's
 * setting; GET /api/tickets/:id does). Nothing until it loads.
 */
export function TicketSkipPermissions({
  api,
  ticketId,
  version,
}: {
  api: ApiClient;
  ticketId: string;
  version: string;
}) {
  const { ticket, setTicket } = useTicket(api, ticketId, version);
  if (ticket === null) return null;
  return (
    <>
      <SkipPermissionsSection api={api} ticket={ticket} onChanged={setTicket} />
      <AgentRuntimeSection api={api} ticket={ticket} onChanged={setTicket} />
    </>
  );
}

/**
 * 06 §Attachments: the human's attachments from the ticket ("Attachments") and from the chat
 * ("Added in chat"), and what the agents attached ("From the agent", grouped by state). Each section only when it has files.
 */
export function TicketAttachmentSections({
  api,
  ticket,
}: {
  api: ApiClient;
  ticket: Pick<TicketDetail, 'attachments'>;
}) {
  const { human, agent } = splitAttachments(ticket.attachments ?? []);
  const { original, chat } = splitHumanByOrigin(human);
  return (
    <>
      {original.length > 0 && (
        <section aria-label="Attachments">
          <h3>Attachments</h3>
          <AttachmentGallery api={api} attachments={original} />
        </section>
      )}
      {chat.length > 0 && (
        <section aria-label="Added in chat">
          <h3>Added in chat</h3>
          <AttachmentGallery api={api} attachments={chat} />
        </section>
      )}
      <AgentAttachments api={api} attachments={agent} />
    </>
  );
}
