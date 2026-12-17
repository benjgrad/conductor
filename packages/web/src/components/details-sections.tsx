// The Details tab's building blocks (UX-7 moved them here from DetailPanel, unchanged): the
// agent card, workflow, spend & time, and the approve/cancel actions; UXR-84 the session insight.
import {
  isAgentRequest,
  type MachineDto,
  type SessionDetail,
  type SessionInsightResponse,
} from '@conductor/shared';
import { useEffect, useState } from 'react';
import { errorMessage, type ApiClient } from '../api/client.js';
import { AgentAvatar, cardAgent } from './agent-identity.js';
import { duration, pausedBadge, TERMINAL_STATUSES, usd } from './format.js';
import { PendingChecklist } from './transitions.js';
import { useCopy } from './use-copy.js';
import { SessionWorkflowDiagram } from '../workflow/SessionWorkflowDiagram.js';
import { displayState } from '../workflow/review.js';

/**
 * ADR-0011: an old workflow version offers no human transitions (`human_transitions` is empty),
 * so it keeps the M1 quick actions and /retry; a newer one has a button per transition instead.
 */
export function isOldVersion(detail: SessionDetail): boolean {
  return detail.card.human_transitions.length === 0;
}

/** UXR-55: a Copy button; "Copied" is the shared toast. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const copy = useCopy();
  return (
    <button
      type="button"
      className="copy"
      aria-label={`Copy ${label}`}
      onClick={() => void copy(text)}
    >
      Copy
    </button>
  );
}

export function AgentCard({
  api,
  detail,
  sessionId,
  name,
}: {
  api: ApiClient;
  detail: SessionDetail;
  sessionId: string;
  name: string;
}) {
  const { card } = detail;
  const machineId = card.machine_id;
  const [machine, setMachine] = useState<MachineDto | null>(null);
  useEffect(() => {
    if (machineId === null) return;
    let cancelled = false;
    api.listMachines().then(
      (list) => {
        if (!cancelled) setMachine(list.find((m) => m.id === machineId) ?? null);
      },
      // Best effort: without the machine list the id alone is shown.
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [api, machineId]);
  const shown = machine?.id === machineId ? machine : null;

  return (
    <section aria-label="Agent" className="agent-card">
      <div className="agent-who">
        <AgentAvatar
          seed={cardAgent(card, detail.agent_name).seed}
          size={80}
          title={`${name}'s avatar`}
        />
        <div>
          <div className="agent-card-name">{name}</div>
          <div className="muted">Claude Code agent</div>
        </div>
      </div>
      <dl className="kv">
        <dt>Machine</dt>
        <dd>
          {machineId === null ? (
            <span className="muted">not on a machine right now</span>
          ) : (
            <span className="machine">
              {shown && (
                <span
                  className={`dot dot-${shown.status}`}
                  role="img"
                  aria-label={shown.status}
                  title={shown.status}
                />
              )}
              <strong>{shown?.hostname ?? machineId}</strong>
              {shown && shown.hostname !== machineId && (
                <span className="muted"> ({machineId})</span>
              )}
              {shown && <span className="muted"> · {shown.status}</span>}
            </span>
          )}
        </dd>
        <dt>Session</dt>
        <dd className="copyable">
          <code>{sessionId}</code>
          <CopyButton text={sessionId} label="session id" />
        </dd>
        {detail.branch && (
          <>
            <dt>Branch</dt>
            <dd>
              <code>{detail.branch}</code>
            </dd>
          </>
        )}
        <dt>Repo</dt>
        <dd>{card.repo}</dd>
        {detail.worktree_path && (
          <>
            <dt>Worktree</dt>
            <dd className="copyable">
              <code>{detail.worktree_path}</code>
              <CopyButton text={detail.worktree_path} label="worktree path" />
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

export function WorkflowSection({ detail }: { detail: SessionDetail }) {
  const { card, workflow } = detail;
  return (
    <section aria-label="Workflow">
      <h4>Workflow</h4>
      <p className="state-line">
        <strong>{card.workflow_state ? displayState(card.workflow_state, workflow) : '—'}</strong>{' '}
        <span className="muted">
          in {workflow.id} v{detail.workflow_version}
        </span>
        {card.badges.includes('waiting_for_build_slot') && (
          <span className="badge badge-slot">waiting for build slot</span>
        )}
      </p>
      {/* A compact list of states; the state diagram (SessionWorkflowDiagram, ADR-0009) follows. */}
      <ol className="states">
        {Object.entries(workflow.states).map(([name, state]) => (
          <li
            key={name}
            className={`state state-${state.type}${name === card.workflow_state ? ' current' : ''}`}
            aria-current={name === card.workflow_state ? 'step' : undefined}
          >
            {name}
          </li>
        ))}
      </ol>
      {card.pending && (
        <PendingChecklist
          pending={card.pending}
          {...(workflow.states[card.pending.to]?.title !== undefined
            ? { toTitle: workflow.states[card.pending.to]!.title! }
            : {})}
        />
      )}
      <SessionWorkflowDiagram detail={detail} />
      {detail.return_to && (
        <p className="muted returns-to">
          Returns to <strong>{detail.return_to}</strong> after the answer.
        </p>
      )}
    </section>
  );
}

/** Approve (event states waiting on ui.approve), pause / resume (ADR-0048) and cancel. */
export function Actions({
  api,
  detail,
  onDone,
}: {
  api: ApiClient;
  detail: SessionDetail;
  onDone: () => void;
}) {
  const { card } = detail;
  const sessionId = card.session_id;
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (sessionId === null || card.status === null || TERMINAL_STATUSES.has(card.status)) return null;

  const state = card.workflow_state ? detail.workflow.states[card.workflow_state] : undefined;
  const canApprove =
    card.status === 'waiting_external' &&
    state?.type === 'event' &&
    state.wait_for.includes('ui.approve');
  // A pending non-agent request on an old version already offers Abort (the quick actions).
  const canCancel = !(
    detail.pending_input &&
    !isAgentRequest(detail.pending_input.kind) &&
    isOldVersion(detail)
  );

  async function run(call: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await call();
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  // ADR-0048: pause in any column to free the machine for other work; Resume carries on.
  const paused = card.status === 'paused';
  const ticketId = card.ticket_id;

  return (
    <section aria-label="Actions" className="actions">
      <h4>Actions</h4>
      {paused && (
        <p className="muted">
          {card.paused?.usage_limit
            ? `${pausedBadge(card.paused).title}. Nothing runs and it holds no machine meanwhile; Resume sends it back now.`
            : 'Paused: nothing runs and it holds no machine until you resume it.'}
        </p>
      )}
      <div className="actions-row">
        {paused ? (
          <button
            type="button"
            disabled={busy}
            title="It carries on where it stopped"
            onClick={() => void run(() => api.resumeTicket(ticketId))}
          >
            Resume
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            title="Stop its agent and free its machine for other work; Resume carries on"
            onClick={() => void run(() => api.pauseTicket(ticketId))}
          >
            Pause
          </button>
        )}
        {canApprove && (
          <div className="approve">
            <input
              aria-label="Approval comment"
              placeholder="comment (optional)"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              disabled={busy}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  api.approve(sessionId, comment.trim() ? { comment: comment.trim() } : {}),
                )
              }
            >
              Approve
            </button>
          </div>
        )}
        {canCancel && (
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => void run(() => api.cancel(sessionId, { reason: 'cancelled from UI' }))}
          >
            Cancel session
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  );
}

/**
 * 09 §Spend tracking: what the session spent and how long it ran. Budgets are not enforced, so
 * there is no limit to measure against.
 */
export function SpendSection({ detail }: { detail: SessionDetail }) {
  return (
    <section aria-label="Spend" className="budget">
      <h4>Spend &amp; time</h4>
      <dl className="spend">
        <dt>Spend</dt>
        <dd>{usd(detail.spend_usd)}</dd>
        <dt>Time</dt>
        <dd>{duration(detail.wall_seconds)}</dd>
      </dl>
    </section>
  );
}

const INSIGHT_OUTCOME: Record<SessionInsightResponse['outcome'], string> = {
  completed: 'Completed',
  abandoned: 'Abandoned',
  blocked: 'Blocked',
  unclear: 'Unclear',
};
const FRICTION_LABEL: Record<string, string> = {
  unclear_requirements: 'Unclear requirements',
  flaky_check: 'Flaky check',
  failing_check: 'Failing check',
  missing_permission: 'Missing permission',
  tool_error: 'Tool error',
  environment: 'Environment',
  rework: 'Rework',
  waiting_on_human: 'Waiting on a human',
  other: 'Other',
};

/**
 * UXR-84 (ADR-0033 P2): a finished session's analyst insight: what happened, and the frictions the
 * analyst saw. Nothing when there is none (404) or it can't be read. Model-written, shown as plain
 * text and labelled so.
 */
export function SessionInsightSection({
  api,
  sessionId,
  finished,
}: {
  api: ApiClient;
  sessionId: string;
  finished: boolean;
}) {
  const [insight, setInsight] = useState<{ id: string; value: SessionInsightResponse } | null>(
    null,
  );
  useEffect(() => {
    if (!finished) return;
    let cancelled = false;
    api.getSessionInsight(sessionId).then(
      (value) => {
        if (!cancelled) setInsight({ id: sessionId, value });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [api, sessionId, finished]);
  const i = finished && insight?.id === sessionId ? insight.value : null;
  if (i === null) return null;
  return (
    <section aria-label="Session insight" className="session-insight">
      <h3>Session insight</h3>
      <p>
        <strong>{INSIGHT_OUTCOME[i.outcome]}.</strong> {i.summary}
      </p>
      {i.frictions.length > 0 && (
        <ul className="si-frictions">
          {i.frictions.map((f, n) => (
            <li key={n}>
              <span className="si-where">
                {FRICTION_LABEL[f.category] ?? f.category}
                {f.state ? ` in ${f.state}` : ''}
                {f.severity >= 3 ? ' · blocked the work' : f.severity === 2 ? ' · cost time' : ''}
              </span>
              <span>{f.evidence}</span>
              <span className="muted">Suggestion: {f.suggestion}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="muted si-by">
        {i.wasted_minutes !== null && i.wasted_minutes > 0
          ? `About ${i.wasted_minutes} min lost, by its estimate. `
          : ''}
        Written by the analyst model ({i.model}).
      </p>
    </section>
  );
}
