import type { Queryable } from '../contracts.js';

// Machine references (an id, or a name / hostname) → the account's unrevoked machines. One
// resolution for `save_schedule`'s `machines`, a new ticket's `machines` and the MCP repo-rule
// tools, so the same words name the same machine everywhere.

export interface MachineRef {
  id: string;
  name: string | null;
  hostname: string;
}

/** A resolved machine: its id and display name (`name`, else the hostname). */
export interface ResolvedMachine {
  id: string;
  name: string;
}

export async function accountMachines(q: Queryable, accountId: string): Promise<MachineRef[]> {
  const r = await q.query<MachineRef>(
    'SELECT id, name, hostname FROM machine WHERE account_id = $1 AND revoked_at IS NULL ' +
      'ORDER BY id',
    [accountId],
  );
  return r.rows;
}

export type ResolveResult =
  { ok: true; machines: ResolvedMachine[] } | { ok: false; message: string };

/** One reference against a list of machines: the id, else the one name or hostname (any case). */
function resolveOne(
  machines: readonly MachineRef[],
  ref: string,
): { ok: true; machine: ResolvedMachine } | { ok: false; message: string } {
  const lower = ref.toLowerCase();
  const byId = machines.find((m) => m.id === ref);
  const byName = machines.filter(
    (m) => m.name?.toLowerCase() === lower || m.hostname.toLowerCase() === lower,
  );
  const hit = byId ?? (byName.length === 1 ? byName[0] : undefined);
  if (hit === undefined) {
    return {
      ok: false,
      message:
        byName.length > 1
          ? `more than one machine is called ${ref}: use its id`
          : `unknown machine ${ref} (an id, name or hostname of one of your machines)`,
    };
  }
  return { ok: true, machine: { id: hit.id, name: hit.name ?? hit.hostname } };
}

/** Every reference, de-duplicated, in order. An empty list resolves to no machines. */
export async function resolveMachineRefs(
  q: Queryable,
  accountId: string,
  refs: readonly string[],
): Promise<ResolveResult> {
  if (refs.length === 0) return { ok: true, machines: [] };
  const machines = await accountMachines(q, accountId);
  const out: ResolvedMachine[] = [];
  for (const ref of refs) {
    const r = resolveOne(machines, ref);
    if (!r.ok) return r;
    if (!out.some((m) => m.id === r.machine.id)) out.push(r.machine);
  }
  return { ok: true, machines: out };
}

/** One reference (MCP tools that act on one machine). */
export async function resolveMachineRef(
  q: Queryable,
  accountId: string,
  ref: string,
): Promise<{ ok: true; machine: ResolvedMachine } | { ok: false; message: string }> {
  return resolveOne(await accountMachines(q, accountId), ref);
}

/** Display names of the given machine ids (revoked ones too); an unknown id maps to null. */
export async function machineNames(
  q: Queryable,
  accountId: string,
  ids: readonly string[],
): Promise<{ id: string; name: string | null }[]> {
  if (ids.length === 0) return [];
  const r = await q.query<{ id: string; name: string }>(
    'SELECT id, COALESCE(name, hostname) AS name FROM machine WHERE account_id = $1 ' +
      'AND id = ANY($2::text[])',
    [accountId, ids],
  );
  return ids.map((id) => ({ id, name: r.rows.find((x) => x.id === id)?.name ?? null }));
}
