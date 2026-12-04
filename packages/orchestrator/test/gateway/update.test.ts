// M2-T18d (ADR-0021 §1–§3): the gateway announces the served daemon build to an outdated daemon,
// shows a draining one as `draining` (no claims), and clears update_failed alerts once the machine
// runs the served build. Real gateway and Postgres: the frame order after `registered` and the
// machine row are what's under test. Needs `pnpm db:up`.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_ACCOUNT_ID } from '@conductor/shared';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { listMachineRows } from '../../src/api/machines.js';
import type { DaemonBuild, DaemonDist } from '../../src/distribution.js';
import { useTestDatabase } from '../db.js';
import { startGateway, type Harness } from './auth-harness.js';
import { FakeDaemon } from './fake-daemon.js';

const db = useTestDatabase();
let h: Harness | undefined;

const SERVED = '0.1.120+abc1234';
const OLD = '0.1.118+def5678';

function build(target: DaemonBuild['target'], sha: string, size: number): DaemonBuild {
  return {
    version: SERVED,
    target,
    file: `conductor-daemon-${SERVED}-${target}.tgz`,
    sha256: sha.repeat(64),
    size,
    path: '/nowhere',
  };
}

/** In memory: the gateway reads only version, file, sha256 and size. */
const DIST: DaemonDist = {
  version: SERVED,
  builds: {
    'x86_64-unknown-linux-gnu': build('x86_64-unknown-linux-gnu', 'a', 1111),
    'aarch64-apple-darwin': build('aarch64-apple-darwin', 'b', 2222),
  },
};

beforeAll(async () => {
  await db.pool.query(
    `INSERT INTO workflow_definition (id, version, definition) VALUES ('m1_basic', 1, $1)
     ON CONFLICT DO NOTHING`,
    [
      readFileSync(
        resolve(
          dirname(fileURLToPath(import.meta.url)),
          '../../../../docs/design/workflows/m1_basic.v1.json',
        ),
        'utf8',
      ),
    ],
  );
});

afterEach(async () => {
  await h?.stop();
  h = undefined;
});

interface Opts {
  dist?: DaemonDist | null;
  version?: string;
  os?: string;
  arch?: string;
  machineId?: string;
}

/** Start a gateway serving `dist` (if none started) and register a v2 daemon on it. */
async function registered(opts: Opts = {}): Promise<{ d: FakeDaemon; tag: string }> {
  h ??= await startGateway(db.pool, false, {
    daemonDist: opts.dist === undefined ? DIST : opts.dist,
  });
  const tag = `t-${randomUUID().slice(0, 8)}`;
  const d = await FakeDaemon.connect(h.port, opts.machineId ?? `m-${tag}`);
  h.daemons.push(d);
  d.register({
    tags: [tag],
    protocol_version: 2,
    daemon_version: opts.version ?? OLD,
    os: opts.os ?? 'linux',
    arch: opts.arch ?? 'x64',
  });
  await d.next('registered');
  await d.settle();
  return { d, tag };
}

const updates = (d: FakeDaemon) => d.received.filter((m) => m.type === 'update_available');
const outboxCount = async () =>
  Number((await db.pool.query<{ n: string }>('SELECT count(*) AS n FROM outbox')).rows[0]!.n);
const status = async (machineId: string) =>
  (await db.pool.query<{ status: string }>('SELECT status FROM machine WHERE id = $1', [machineId]))
    .rows[0]!.status;

describe('update_available', () => {
  it('an outdated daemon gets one, after registered, for its platform; no outbox row', async () => {
    const before = await outboxCount();
    const { d } = await registered();
    const ups = updates(d);
    expect(ups).toHaveLength(1);
    expect(ups[0]).toMatchObject({
      seq: null,
      session_id: null,
      fencing_token: null,
      payload: {
        version: SERVED,
        file: `conductor-daemon-${SERVED}-x86_64-unknown-linux-gnu.tgz`,
        sha256: 'a'.repeat(64),
        size: 1111,
      },
    });
    expect(d.received.findIndex((m) => m.type === 'registered')).toBeLessThan(
      d.received.indexOf(ups[0]!),
    );
    expect(await outboxCount()).toBe(before);
  });

  it('picks the build by os/arch', async () => {
    const { d } = await registered({ os: 'darwin', arch: 'arm64' });
    expect(updates(d).map((u) => u.type === 'update_available' && u.payload.size)).toEqual([2222]);
  });

  it('is sent again on every register (idempotent by construction)', async () => {
    const { d } = await registered();
    d.register({ protocol_version: 2, daemon_version: OLD, os: 'linux', arch: 'x64' });
    await d.next('registered');
    await d.settle();
    expect(updates(d)).toHaveLength(2);
  });

  it('none for a daemon on the served build, without a served build, or without a build for its platform', async () => {
    const current = await registered({ version: SERVED });
    const noBuild = await registered({ os: 'linux', arch: 'arm64' });
    expect(updates(current.d)).toEqual([]);
    expect(updates(noBuild.d)).toEqual([]);
    await h!.stop();
    h = undefined;
    const none = await registered({ dist: null });
    expect(updates(none.d)).toEqual([]);
  });
});

describe('draining', () => {
  it('a draining heartbeat sets draining and gets no work; a clean one sets online', async () => {
    const { d, tag } = await registered();
    await db.pool.query(
      `INSERT INTO ticket (repo, title, workflow_id, required_tags)
       VALUES ('github.com/x/app', 'drain', 'm1_basic', $1)`,
      [[tag]],
    );
    d.inventory();
    d.heartbeat([], { reason: 'update', version: SERVED });
    await d.settle();
    expect(await status(d.machineId)).toBe('draining');
    d.requestWork();
    expect((await d.next('no_work')).type).toBe('no_work');

    d.heartbeat();
    await d.settle();
    expect(await status(d.machineId)).toBe('online');
    d.requestWork();
    expect((await d.next('work_assignment')).type).toBe('work_assignment');
  });
});

describe('update_failed alerts', () => {
  it('are listed on the machine until it registers on the served build', async () => {
    const at = '2026-12-04T10:00:00.000Z';
    const { d } = await registered();
    d.alert(1, { kind: 'update_failed', version: SERVED, stage: 'trial', error: 'exit 1', at });
    await d.settle();
    const row = async () =>
      (await listMachineRows(db.pool, LOCAL_ACCOUNT_ID, SERVED)).find((m) => m.id === d.machineId)!;
    expect((await row()).update_alerts).toEqual([
      { kind: 'update_failed', version: SERVED, stage: 'trial', error: 'exit 1', at },
    ]);

    // Still outdated: the alert stays.
    d.register({ protocol_version: 2, daemon_version: OLD, os: 'linux', arch: 'x64' });
    await d.next('registered');
    await d.settle();
    expect((await row()).update_alerts).toHaveLength(1);

    d.register({ protocol_version: 2, daemon_version: SERVED, os: 'linux', arch: 'x64' });
    await d.next('registered');
    await d.settle();
    expect((await row()).update_alerts).toEqual([]);
  });
});
