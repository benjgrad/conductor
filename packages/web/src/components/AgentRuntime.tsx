// ADR-0051: which agent CLI (Claude Code or Codex) a ticket's conversations run on. A ticket can
// be pinned to one; otherwise the machine's default decides (`auto` routes by usage). A pin
// applies from the next fresh conversation: a resume keeps its conversation's runtime.
import {
  AGENT_RUNTIME_LABELS,
  type AgentRuntime,
  type AgentUsage,
  type TicketDetail,
} from '@conductor/shared';
import { useId, useState } from 'react';
import { errorMessage, type ApiClient } from '../api/client.js';

type Choice = 'default' | AgentRuntime;

/** The ticket's "Agent" section: machine default / Claude / Codex, editable in any column. */
export function AgentRuntimeSection({
  api,
  ticket,
  onChanged,
}: {
  api: ApiClient;
  ticket: Pick<TicketDetail, 'id' | 'agent_runtime' | 'session_agent_runtime'>;
  onChanged: (t: TicketDetail) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectId = useId();
  const current = ticket.session_agent_runtime ?? null;

  async function save(value: AgentRuntime | null) {
    setSaving(true);
    setError(null);
    try {
      onChanged(await api.setAgentRuntime(ticket.id, { agent_runtime: value }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Agent runtime" className="agent-runtime">
      <h3>Agent</h3>
      <label htmlFor={selectId}>Runs on</label>{' '}
      <select
        id={selectId}
        value={(ticket.agent_runtime ?? 'default') satisfies Choice}
        disabled={saving}
        onChange={(e) => {
          const c = e.target.value as Choice;
          void save(c === 'default' ? null : c);
        }}
      >
        <option value="default">Machine default</option>
        <option value="claude">{AGENT_RUNTIME_LABELS.claude}</option>
        <option value="codex">{AGENT_RUNTIME_LABELS.codex}</option>
      </select>
      {current !== null && (
        <p className="muted">Current conversation: {AGENT_RUNTIME_LABELS[current]}</p>
      )}
      {error !== null && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  );
}

/** "62% · resets 15:00" for one usage window. */
function windowText(w: AgentUsage['windows'][number]): string {
  const used =
    w.status === 'rejected'
      ? 'limit reached'
      : w.used_percent === null
        ? 'unknown'
        : `${Math.round(w.used_percent)}%`;
  const resets =
    w.resets_at === null
      ? ''
      : ` · resets ${new Date(w.resets_at).toLocaleString(undefined, {
          weekday: 'short',
          hour: '2-digit',
          minute: '2-digit',
        })}`;
  return `${used}${resets}`;
}

/** A machine's per-runtime usage windows, as its last heartbeat reported them. */
export function AgentUsageList({ usage }: { usage: readonly AgentUsage[] | null }) {
  if (usage === null || usage.every((u) => u.windows.length === 0)) {
    return <p className="muted">No usage reported yet.</p>;
  }
  return (
    <ul aria-label="Agent usage" className="agent-usage">
      {usage.flatMap((u) =>
        u.windows.map((w) => (
          <li key={`${u.runtime}:${w.window}`}>
            <span>
              {AGENT_RUNTIME_LABELS[u.runtime]} {w.window.replace(/_/g, ' ')}
            </span>{' '}
            <meter
              min={0}
              max={100}
              high={90}
              value={w.status === 'rejected' ? 100 : Math.min(100, w.used_percent ?? 0)}
              aria-label={`${AGENT_RUNTIME_LABELS[u.runtime]} ${w.window}`}
            />{' '}
            <span>{windowText(w)}</span>
          </li>
        )),
      )}
    </ul>
  );
}
