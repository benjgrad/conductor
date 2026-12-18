import {
  AGENT_RUNTIME_DEFAULTS,
  RepoRuleListSchema,
  type AgentRuntimeDefault,
  type MachineCapabilityDto,
  type MachineDetail,
  type UpdateMachineRequest,
} from '@conductor/shared';
import { useState, type FormEvent } from 'react';
import { errorMessage } from '../api/client.js';
import { ago } from '../components/format.js';
import { Sheet } from '../components/Sheet.js';
import { SkipPermissionsConfirm } from '../components/SkipPermissions.js';
import { AgentUsageList } from '../components/AgentRuntime.js';
import { useToast } from '../components/Toast.js';
import { cannotTakeReasons, machineProblems, shortRepo } from './format.js';
import { RenameForm } from './RenameForm.js';
import { UpgradeSection } from './UpgradeNotice.js';

const KINDS: { key: keyof MachineDetail['capabilities']; title: string }[] = [
  { key: 'cli', title: 'CLIs' },
  { key: 'mcp', title: 'MCP servers' },
  { key: 'skill', title: 'Skills' },
  { key: 'agent', title: 'Agents' },
  { key: 'claude', title: 'Claude' },
  { key: 'codex', title: 'Codex' },
];

interface MachineDrawerProps {
  machine: MachineDetail;
  onClose: () => void;
  /** Saves the repo rules (PATCH /api/machines/:id); rejects with the API error. */
  onSaveRules: (req: UpdateMachineRequest) => Promise<unknown>;
  /** Renames the machine (the drawer stays open). */
  onRename: (name: string) => void;
  /** Asks to revoke it (the page closes the drawer and shows the confirmation). */
  onRevoke: () => void;
}

/**
 * One machine's inventory (ADR-0013 §Inventory): repos, capabilities by kind, open alerts, its repo
 * rules (amendment 2026-10-30), and the queued tickets it can't take (M2-T16a).
 */
export function MachineDrawer({
  machine,
  onClose,
  onSaveRules,
  onRename,
  onRevoke,
}: MachineDrawerProps) {
  const problems = machineProblems(machine, machine);
  const [renaming, setRenaming] = useState(false);
  return (
    <Sheet
      title={machine.name}
      ariaLabel={`Machine ${machine.name}`}
      className="machine-drawer"
      onClose={onClose}
    >
      <p className="machine-sub">
        {machine.hostname}
        {machine.os && ` · ${machine.os}`}
        {machine.arch && `/${machine.arch}`}
      </p>
      {machine.revoked_at === null &&
        (renaming ? (
          <RenameForm
            name={machine.name}
            onCancel={() => setRenaming(false)}
            onSave={(name) => {
              setRenaming(false);
              onRename(name);
            }}
          />
        ) : (
          <div className="machine-drawer-actions">
            <button
              type="button"
              aria-label={`Rename ${machine.name}`}
              onClick={() => setRenaming(true)}
            >
              Rename
            </button>
            <button
              type="button"
              className="danger"
              aria-label={`Revoke ${machine.name}`}
              onClick={onRevoke}
            >
              Revoke…
            </button>
          </div>
        ))}
      {problems.length > 0 && (
        <section aria-label="Problems">
          <h3>Problems</h3>
          <ul className="machine-problems">
            {problems.map((p) => (
              <li key={p.key} className="machine-warning">
                ⚠ {p.text}
              </li>
            ))}
          </ul>
        </section>
      )}
      <UpgradeSection machine={machine} />

      <section aria-label="Open alerts">
        <h3>Open alerts</h3>
        {machine.alerts.length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <ul className="machine-alerts">
            {machine.alerts.map((a) => (
              <li key={a.id}>
                <span className="badge badge-alert">.git changed</span>{' '}
                {a.repo && <code>{shortRepo(a.repo)}</code>} {ago(a.created_at)}
                <ul>
                  {a.files.map((f) => (
                    <li key={f}>
                      <code>{f}</code>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Repos">
        <h3>Repos</h3>
        {machine.repos.length === 0 ? (
          <p className="muted">None found under the daemon's repo roots.</p>
        ) : (
          <div className="table-scroll">
            <table className="machines-table">
              <thead>
                <tr>
                  <th>Remote</th>
                  <th>Path</th>
                  <th>Mode</th>
                </tr>
              </thead>
              <tbody>
                {machine.repos.map((r) => (
                  <tr key={r.path}>
                    <td>{r.remote ?? <span className="muted">no remote (not routable)</span>}</td>
                    <td>
                      <code>{r.path}</code>
                    </td>
                    <td>{r.mode}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <RepoRules key={machine.id} machine={machine} onSave={onSaveRules} />
      {machine.revoked_at === null && (
        <>
          <SkipPermissionsDefault
            key={`skip-${machine.id}`}
            machine={machine}
            onSave={onSaveRules}
          />
          <AgentRuntimeDefault key={`agent-${machine.id}`} machine={machine} onSave={onSaveRules} />
        </>
      )}

      <section aria-label="Capabilities">
        <h3>Capabilities</h3>
        {KINDS.map(({ key, title }) => (
          <div key={key} className="machine-caps">
            <h4>{title}</h4>
            {machine.capabilities[key].length === 0 ? (
              <p className="muted">None.</p>
            ) : (
              <ul aria-label={title}>
                {machine.capabilities[key].map((c) => (
                  <li key={`${c.name}@${c.repo ?? ''}`}>{capabilityText(c)}</li>
                ))}
              </ul>
            )}
          </div>
        ))}
        <div className="machine-caps">
          <h4>Can't take</h4>
          {machine.cannot_take.length === 0 ? (
            <p className="muted">None: it can take every queued ticket.</p>
          ) : (
            <ul aria-label="Can't take" className="machine-cannot-take">
              {machine.cannot_take.map((t) => (
                <li key={t.ticket_id}>
                  {t.title}: <span className="muted">{cannotTakeReasons(t).join('; ')}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </Sheet>
  );
}

function capabilityText(c: MachineCapabilityDto): string {
  const parts = [c.name];
  if (c.version !== null) parts.push(c.version);
  if (c.authed !== null) parts.push(c.authed ? '(signed in)' : '(not signed in)');
  if (c.repo !== null) parts.push(`in ${shortRepo(c.repo)}`);
  return parts.join(' ');
}

const lines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');

/** A rule list as typed (one pattern per line), validated with the API's schema. */
function parseRules(text: string, label: string): { ok: string[] } | { error: string } {
  const parsed = RepoRuleListSchema.safeParse(lines(text));
  if (parsed.success) return { ok: parsed.data };
  const issue = parsed.error.issues[0];
  const at = typeof issue?.path[0] === 'number' ? lines(text)[issue.path[0]] : undefined;
  return {
    error: `${label}: ${at !== undefined ? `${at} is not` : 'expected'} host/org/repo or host/org/*`,
  };
}

/**
 * The machine's repo rules (ADR-0013 amendment 2026-10-30): the repos it may take (empty = any) and
 * those only it takes, one `host/org/repo` or `host/org/*` per line.
 */
function RepoRules({
  machine,
  onSave,
}: {
  machine: MachineDetail;
  onSave: (req: UpdateMachineRequest) => Promise<unknown>;
}) {
  const [allow, setAllow] = useState((machine.repo_allow ?? []).join('\n'));
  const [exclusive, setExclusive] = useState(machine.repo_exclusive.join('\n'));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const toast = useToast();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const a = parseRules(allow, 'Only take these repos');
    const x = parseRules(exclusive, 'Only this machine takes');
    if ('error' in a) return setError(a.error);
    if ('error' in x) return setError(x.error);
    setError(null);
    setSaving(true);
    try {
      await onSave({ repo_allow: a.ok.length === 0 ? null : a.ok, repo_exclusive: x.ok });
      toast('Repo rules saved');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Repo rules">
      <h3>Repo rules</h3>
      <form className="machine-rules" onSubmit={(e) => void submit(e)}>
        <label>
          Only take these repos <span className="muted">(empty: any repo)</span>
          <textarea
            rows={3}
            value={allow}
            placeholder="github.com/org/*"
            onChange={(e) => setAllow(e.target.value)}
          />
        </label>
        <label>
          Only this machine takes{' '}
          <span className="muted">(other machines never start these, even while it's offline)</span>
          <textarea
            rows={3}
            value={exclusive}
            placeholder="github.com/work-org/*"
            onChange={(e) => setExclusive(e.target.value)}
          />
        </label>
        {error !== null && (
          <p className="machine-warning" role="alert">
            {error}
          </p>
        )}
        <div>
          <button type="submit" className="primary" disabled={saving}>
            Save rules
          </button>
        </div>
      </form>
    </section>
  );
}

/**
 * ADR-0039: the machine's default for "skip permissions" (a ticket's own setting wins). Turning it
 * on asks first; it applies to each session's next process start.
 */
function SkipPermissionsDefault({
  machine,
  onSave,
}: {
  machine: MachineDetail;
  onSave: (req: UpdateMachineRequest) => Promise<unknown>;
}) {
  const [on, setOn] = useState(machine.skip_permissions_default);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();

  async function save(value: boolean) {
    setSaving(true);
    setError(null);
    try {
      await onSave({ skip_permissions_default: value });
      setOn(value);
      toast(value ? 'Agents here skip permissions by default' : 'Agents here ask for permissions');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Agent permissions">
      <h3>Agent permissions</h3>
      <label>
        <input
          type="checkbox"
          checked={on}
          disabled={saving}
          onChange={(e) => {
            if (e.target.checked) setConfirming(true);
            else void save(false);
          }}
        />{' '}
        Skip permissions by default{' '}
        <span className="muted">(a ticket's own setting wins; reviewers and QA never skip)</span>
      </label>
      {!machine.skip_permissions_supported && (
        <p className="machine-warning">
          ⚠ This machine's daemon is too old to skip permissions: update it for this to apply.
        </p>
      )}
      {error !== null && (
        <p className="machine-warning" role="alert">
          {error}
        </p>
      )}
      {confirming && (
        <SkipPermissionsConfirm
          scope="machine"
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void save(true);
          }}
        />
      )}
    </section>
  );
}

/**
 * ADR-0051: the machine's default agent runtime for new conversations (a ticket's pin wins), and
 * the usage windows its agents last reported. `auto` prefers Claude and moves new conversations
 * to Codex while a Claude window is at 90% or more.
 */
function AgentRuntimeDefault({
  machine,
  onSave,
}: {
  machine: MachineDetail;
  onSave: (req: UpdateMachineRequest) => Promise<unknown>;
}) {
  const [value, setValue] = useState<AgentRuntimeDefault>(machine.agent_runtime_default);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const hasCodex = machine.agent_runtimes.includes('codex');

  async function save(next: AgentRuntimeDefault) {
    setSaving(true);
    setError(null);
    try {
      await onSave({ agent_runtime_default: next });
      setValue(next);
      toast(`New conversations here: ${AGENT_RUNTIME_DEFAULT_LABELS[next]}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Agent runtime">
      <h3>Agent</h3>
      <label>
        Default agent{' '}
        <select
          value={value}
          disabled={saving}
          onChange={(e) => void save(e.target.value as AgentRuntimeDefault)}
        >
          {AGENT_RUNTIME_DEFAULTS.map((d) => (
            <option key={d} value={d}>
              {AGENT_RUNTIME_DEFAULT_LABELS[d]}
            </option>
          ))}
        </select>{' '}
        <span className="muted">(a ticket's own choice wins)</span>
      </label>
      {!hasCodex && (
        <p className="muted">
          Codex isn't installed on this machine (or its daemon is too old): every agent runs on
          Claude.
        </p>
      )}
      <AgentUsageList usage={machine.agent_usage} />
      {error !== null && (
        <p className="machine-warning" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

const AGENT_RUNTIME_DEFAULT_LABELS: Record<AgentRuntimeDefault, string> = {
  auto: 'Auto (Claude, Codex near the usage limit)',
  claude: 'Claude',
  codex: 'Codex',
};
