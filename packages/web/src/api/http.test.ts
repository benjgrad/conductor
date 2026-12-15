import {
  API_PATHS,
  BOARD_SSE_FIXTURES,
  ENROLLMENT_TOKEN_CREATED_FIXTURE,
  MACHINE_DETAIL_FIXTURE,
  MACHINE_ROW_FIXTURES,
  OUTPUT_CHUNK_FIXTURE,
  TRANSITION_REQUEST_FIXTURES,
  type BoardSseEvent,
  type OutputChunk,
} from '@conductor/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from './client.js';
import {
  backoffDelay,
  createHttpApi,
  StreamDisconnectedError,
  type EventSourceLike,
} from './http.js';
import { mockSchedules, SEED_IDS } from './mock-data.js';
import { createMockApi } from './mock.js';

// Unit tests with a recorded fetch and a scripted EventSource (no network). The real-HTTP
// round trip is in http.server.test.ts.

const now = () => new Date('2026-10-22T12:00:00.000Z');
const SESSION = '7d0c5b1e-3f4a-4b7e-9c2d-1a2b3c4d5e6f';
const INPUT = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

interface Call {
  url: string;
  method: string;
  body: unknown;
  contentType: string | undefined;
}

function recordingFetch(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fn = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: Call = {
      url: input instanceof Request ? input.url : input.toString(),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      contentType: headers['content-type'],
    };
    calls.push(call);
    return Promise.resolve(respond(call));
  };
  return { calls, fetch: fn };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

class FakeEventSource implements EventSourceLike {
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  closed = false;
  private readonly listeners = new Map<string, ((ev: MessageEvent<string>) => void)[]>();
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (ev: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.(new Event('open'));
  }
  fail() {
    this.onerror?.(new Event('error'));
  }
  emit(type: string, data: unknown) {
    const ev = new MessageEvent<string>(type, { data: JSON.stringify(data) });
    for (const l of this.listeners.get(type) ?? []) l(ev);
  }
}

function sources() {
  const all: FakeEventSource[] = [];
  return {
    all,
    factory: (url: string) => {
      const es = new FakeEventSource(url);
      all.push(es);
      return es;
    },
    last: () => all.at(-1)!,
  };
}

const ev = <T extends BoardSseEvent['type']>(type: T, id: number) => ({
  ...BOARD_SSE_FIXTURES[type],
  id,
});

describe('createHttpApi workflows (ADR-0009)', () => {
  it('GET /api/workflows/:id[?version=N] and POST /api/workflows {definition}', async () => {
    const detail = await createMockApi({ now }).getWorkflow('m1_basic');
    const { calls, fetch } = recordingFetch(({ method }) =>
      method === 'GET' ? json(200, detail) : json(201, { id: 'm1_basic', version: 3 }),
    );
    const api = createHttpApi({ fetch });
    // `versions` is optional and survives the parse only once the shared schema has it.
    const { id, version, created_at, definition } = detail;
    expect(await api.getWorkflow('m1_basic')).toMatchObject({
      id,
      version,
      created_at,
      definition,
    });
    await api.getWorkflow('m1_basic', 1);
    expect(await api.saveWorkflow(detail.definition)).toEqual({ id: 'm1_basic', version: 3 });
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', '/api/workflows/m1_basic', undefined],
      ['GET', '/api/workflows/m1_basic?version=1', undefined],
      ['POST', '/api/workflows', { definition: detail.definition }],
    ]);
  });

  it('UXR-87: GET and POST /api/workflows/:id/default', async () => {
    const definition = (await createMockApi({ now }).getWorkflow('conductor')).definition;
    const cmp = { version: 4, base_version: 3, definition, diff: { changes: [], more_changes: 0 } };
    const { calls, fetch } = recordingFetch(({ method }) =>
      method === 'GET' ? json(200, cmp) : json(201, { id: 'conductor', version: 4 }),
    );
    const api = createHttpApi({ fetch });
    expect(await api.getWorkflowDefault('conductor')).toEqual(cmp);
    expect(await api.adoptDefaultWorkflow('conductor', 3)).toEqual({
      id: 'conductor',
      version: 4,
    });
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', '/api/workflows/conductor/default', undefined],
      ['POST', '/api/workflows/conductor/default', { base_version: 3 }],
    ]);
  });

  it('UXR-70/73: a save note; proposals filtered by kind and target', async () => {
    const detail = await createMockApi({ now }).getWorkflow('m1_basic');
    const { calls, fetch } = recordingFetch(({ method }) =>
      method === 'POST'
        ? json(201, { id: 'm1_basic', version: 3 })
        : json(200, { proposals: [], next_cursor: null, total: 0 }),
    );
    const api = createHttpApi({ fetch });
    await api.saveWorkflow(detail.definition, { note: '  Fewer questions ' });
    await api.saveWorkflow(detail.definition, { note: '   ' });
    await api.listChangeProposals({
      status: 'proposed',
      kind: 'repo_checks',
      target: 'github.com/acme/api',
    });
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['POST', '/api/workflows', { definition: detail.definition, note: 'Fewer questions' }],
      ['POST', '/api/workflows', { definition: detail.definition }],
      [
        'GET',
        '/api/change-proposals?status=proposed&kind=repo_checks&target=github.com%2Facme%2Fapi',
        undefined,
      ],
    ]);
  });

  it('carries 400 invalid_workflow details on the ApiRequestError', async () => {
    const details = [{ path: 'states.build.on.fail.goto', message: 'rule 1: unknown state' }];
    const { fetch } = recordingFetch(() =>
      json(400, { error: { code: 'invalid_workflow', message: 'invalid', details } }),
    );
    const def = (await createMockApi({ now }).getWorkflow('m1_basic')).definition;
    const err = await createHttpApi({ fetch })
      .saveWorkflow(def)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err).toMatchObject({ status: 400, code: 'invalid_workflow', details });
  });
});

describe('createHttpApi REST', () => {
  it('maps every method to its API_PATHS route, method and JSON body', async () => {
    const mock = createMockApi({ now });
    const board = await mock.getBoard();
    const detail = await mock.getSession(SEED_IDS.askOlder.session);
    const workflows = await mock.listWorkflows();
    const ticket = {
      id: '0b6f2a7c-8d1e-4f3a-a5b6-c7d8e9f0a1b2',
      external_ref: null,
      repo: 'r',
      title: 't',
      body: '',
      workflow_id: 'm1_basic',
      workflow_version: null,
      required_tags: [],
      repo_allow_machines: null,
      status: 'ready',
      priority: 3,
      created_at: '2026-10-22T12:00:00.000Z',
    };
    const { calls, fetch } = recordingFetch(({ url, method }) => {
      if (method === 'GET' && url.endsWith(API_PATHS.board)) return json(200, board);
      if (method === 'GET' && url.endsWith(API_PATHS.workflows)) return json(200, workflows);
      if (method === 'GET') return json(200, detail);
      if (url.endsWith(API_PATHS.tickets)) return json(201, ticket);
      return json(202, { ok: true });
    });
    const api = createHttpApi({ baseUrl: 'http://orch:7400/', fetch });

    expect(await api.getBoard()).toEqual(board);
    expect(await api.getSession(SESSION)).toEqual(detail);
    expect(await api.listWorkflows()).toEqual(workflows);
    expect(await api.answer(SESSION, { input_request_id: INPUT, answer: 'retry' })).toEqual({
      ok: true,
    });
    await api.answer(SESSION, { input_request_id: INPUT, answer: 'skip to done', goto: 'done' });
    await api.approve(SESSION, { comment: 'lgtm' });
    await api.approve(SESSION);
    await api.cancel(SESSION, { reason: 'aborted from UI' });
    await api.cancel(SESSION);
    await api.cancelTicket(ticket.id, { reason: 'duplicate' });
    await api.reopenTicket(ticket.id);
    expect(
      await api.createTicket({
        title: 't',
        body: '',
        repo: 'r',
        workflow_id: 'm1_basic',
        kind: 'work',
      }),
    ).toEqual(ticket);

    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', 'http://orch:7400/api/board', undefined],
      ['GET', `http://orch:7400/api/sessions/${SESSION}`, undefined],
      ['GET', 'http://orch:7400/api/workflows', undefined],
      [
        'POST',
        `http://orch:7400/api/sessions/${SESSION}/input`,
        { input_request_id: INPUT, answer: 'retry' },
      ],
      [
        'POST',
        `http://orch:7400/api/sessions/${SESSION}/input`,
        { input_request_id: INPUT, answer: 'skip to done', goto: 'done' },
      ],
      ['POST', `http://orch:7400/api/sessions/${SESSION}/approve`, { comment: 'lgtm' }],
      ['POST', `http://orch:7400/api/sessions/${SESSION}/approve`, {}],
      ['POST', `http://orch:7400/api/sessions/${SESSION}/cancel`, { reason: 'aborted from UI' }],
      ['POST', `http://orch:7400/api/sessions/${SESSION}/cancel`, {}],
      ['POST', `http://orch:7400/api/tickets/${ticket.id}/cancel`, { reason: 'duplicate' }],
      ['POST', `http://orch:7400/api/tickets/${ticket.id}/reopen`, {}],
      [
        'POST',
        'http://orch:7400/api/tickets',
        { title: 't', body: '', repo: 'r', workflow_id: 'm1_basic', kind: 'work' },
      ],
    ]);
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.contentType)).toEqual(
      Array(9).fill('application/json'),
    );
  });

  it('getTranscript and reopen (ADR-0008) use their API_PATHS routes', async () => {
    const transcript = {
      machine_id: 'mbp-ben',
      truncated: false,
      chunks: [{ ...OUTPUT_CHUNK_FIXTURE, seq: 0, stream: 'user', text: 'hi' }],
    };
    const NEW = '0b6f2a7c-8d1e-4f3a-a5b6-c7d8e9f0a1b2';
    const { calls, fetch } = recordingFetch(({ method }) =>
      method === 'GET' ? json(200, transcript) : json(202, { session_id: NEW }),
    );
    const api = createHttpApi({ baseUrl: 'http://orch:7400', fetch });
    expect(await api.getTranscript(SESSION)).toEqual(transcript);
    expect(await api.reopen(SESSION, { text: 'Make it blue' })).toEqual({ session_id: NEW });
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', `http://orch:7400${API_PATHS.sessionTranscript(SESSION)}`, undefined],
      ['POST', `http://orch:7400${API_PATHS.sessionReopen(SESSION)}`, { text: 'Make it blue' }],
    ]);
  });

  it('transition (ADR-0011) posts {name, text} to its API_PATHS route', async () => {
    const { calls, fetch } = recordingFetch(() => json(202, { ok: true }));
    const api = createHttpApi({ baseUrl: 'http://orch:7400', fetch });
    const { waiting_on_someone, done } = TRANSITION_REQUEST_FIXTURES;
    expect(await api.transition(SESSION, waiting_on_someone!)).toEqual({ ok: true });
    await api.transition(SESSION, done!);
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['POST', `http://orch:7400${API_PATHS.sessionTransition(SESSION)}`, waiting_on_someone],
      ['POST', `http://orch:7400${API_PATHS.sessionTransition(SESSION)}`, { name: 'done' }],
    ]);
  });

  it('defaults to same-origin paths (the Vite dev proxy)', async () => {
    const { calls, fetch } = recordingFetch(() => json(200, []));
    await createHttpApi({ fetch }).listWorkflows();
    expect(calls[0]!.url).toBe('/api/workflows');
  });

  it('listRepos: GET /api/repos, parsed', async () => {
    const list = [
      { repo: 'github.com/o/app', ticket_count: 2, last_used_at: '2026-10-22T12:00:00.000Z' },
      { repo: 'github.com/o/lib', ticket_count: 0, last_used_at: null },
    ];
    const { calls, fetch } = recordingFetch(() => json(200, list));
    expect(await createHttpApi({ fetch }).listRepos()).toEqual(list);
    expect(calls.map((c) => [c.method, c.url])).toEqual([['GET', API_PATHS.repos]]);
  });

  it('repo checks (ADR-0030): GET list and ?repo=, PUT, DELETE with a JSON body', async () => {
    const dto = {
      repo: 'github.com/o/app',
      setup: null,
      checks: [{ name: 'Tests', cmd: 'make test' }],
      updated_at: '2026-10-22T12:00:00.000Z',
      updated_by: 'ben@example.com',
    };
    const detail = { repo: dto.repo, override: dto, effective: [] };
    const { calls, fetch } = recordingFetch(({ method, url }) => {
      if (method === 'GET') return json(200, url.includes('?repo=') ? detail : { repos: [dto] });
      if (method === 'PUT') return json(200, dto);
      return json(200, { ok: true });
    });
    const api = createHttpApi({ fetch });
    expect(await api.listRepoChecks()).toEqual({ repos: [dto] });
    expect(await api.getRepoChecks('github.com/o/app')).toEqual(detail);
    const put = { repo: 'github.com/o/app', checks: dto.checks };
    expect(await api.setRepoChecks(put)).toEqual(dto);
    expect(await api.clearRepoChecks('github.com/o/app')).toEqual({ ok: true });
    expect(calls.map((c) => [c.method, c.url, c.body, c.contentType])).toEqual([
      ['GET', API_PATHS.repoChecks, undefined, undefined],
      ['GET', `${API_PATHS.repoChecks}?repo=github.com%2Fo%2Fapp`, undefined, undefined],
      ['PUT', API_PATHS.repoChecks, put, 'application/json'],
      ['DELETE', API_PATHS.repoChecks, { repo: 'github.com/o/app' }, 'application/json'],
    ]);
  });

  it('insights (UXR-84): builds the queries and parses the responses', async () => {
    const since = '2026-10-01T00:00:00.000Z';
    const totals = {
      tickets: 0,
      sessions: 0,
      moves: 0,
      check_runs: 0,
      questions: 0,
      handoffs: 0,
      stops: 0,
      permission_prompts: 0,
      check_skips: 0,
    };
    const metrics = {
      window_days: 7,
      since,
      group_by: 'repo',
      totals,
      groups: [],
      more_groups: 0,
      transitions: [],
      // ADR-0037 P7 (defaults when an older server leaves them out).
      causes: [],
      loops: [],
    };
    const findings = { window_days: 7, since, findings: [], next_cursor: null, total: 0 };
    const report = {
      window_days: 7,
      since,
      insights_enabled: false,
      note: 'off',
      finished_sessions: 0,
      analysed_sessions: 0,
      totals,
      analysed: 0,
      outcomes: {},
      wasted_minutes_reported: 0,
      frictions: [],
      more_frictions: 0,
    };
    const { calls, fetch } = recordingFetch(({ url }) =>
      json(200, url.includes('metrics') ? metrics : url.includes('findings') ? findings : report),
    );
    const api = createHttpApi({ fetch });
    expect(
      await api.getProcessMetrics({ windowDays: 7, groupBy: 'repo', repo: 'github.com/o/a' }),
    ).toEqual(metrics);
    expect(await api.listFindings({ windowDays: 7, cursor: 8 })).toEqual(findings);
    expect(await api.getProcessReport({ windowDays: 7 })).toEqual(report);
    expect(calls.map((c) => c.url)).toEqual([
      `${API_PATHS.insightsMetrics}?window_days=7&group_by=repo&repo=github.com%2Fo%2Fa`,
      `${API_PATHS.insightsFindings}?window_days=7&cursor=8`,
      `${API_PATHS.insightsReport}?window_days=7`,
    ]);
  });

  it('repo check runs and health (UXR-80): GET with the repo and limit in the query', async () => {
    const runs = { repo: 'github.com/o/app', window_days: 30, checks: [] };
    const health = { window_days: 30, repos: [] };
    const { calls, fetch } = recordingFetch(({ url }) =>
      json(200, url.includes('/health') ? health : runs),
    );
    const api = createHttpApi({ fetch });
    expect(await api.getRepoCheckRuns('github.com/o/app')).toEqual(runs);
    expect(await api.getRepoCheckRuns('github.com/o/app', 3)).toEqual(runs);
    expect(await api.getRepoChecksHealth()).toEqual(health);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', `${API_PATHS.repoCheckRuns}?repo=github.com%2Fo%2Fapp`],
      ['GET', `${API_PATHS.repoCheckRuns}?repo=github.com%2Fo%2Fapp&limit=3`],
      ['GET', API_PATHS.repoChecksHealth],
    ]);
  });

  it('schedules (ADR-0032, UXR-83): GET, POST, PATCH, DELETE {}, run {force}', async () => {
    const [dto] = mockSchedules(now());
    const ran = { ticket_id: SEED_IDS.running.ticket, schedule: dto };
    const { calls, fetch } = recordingFetch(({ method, url }) => {
      if (method === 'GET') return json(200, { schedules: [dto] });
      if (url.endsWith('/run')) return json(201, ran);
      if (method === 'DELETE') return json(200, { ok: true });
      return json(method === 'POST' ? 201 : 200, dto);
    });
    const api = createHttpApi({ fetch });
    const id = dto!.id;
    expect(await api.listSchedules()).toEqual({ schedules: [dto] });
    const create = {
      name: 'PR sweep',
      cron: '0 9 * * 1-5',
      title: 'Sweep',
      repo: 'github.com/o/app',
      kind: 'work' as const,
    };
    expect(await api.saveSchedule(null, create)).toEqual(dto);
    const patch = { enabled: false, expected_updated_at: dto!.updated_at };
    expect(await api.saveSchedule(id, patch)).toEqual(dto);
    expect(await api.deleteSchedule(id)).toEqual({ ok: true });
    expect(await api.runScheduleNow(id)).toEqual(ran);
    expect(await api.runScheduleNow(id, { force: true })).toEqual(ran);
    expect(calls.map((c) => [c.method, c.url, c.body, c.contentType])).toEqual([
      ['GET', API_PATHS.schedules, undefined, undefined],
      ['POST', API_PATHS.schedules, create, 'application/json'],
      ['PATCH', API_PATHS.schedule(id), patch, 'application/json'],
      ['DELETE', API_PATHS.schedule(id), {}, 'application/json'],
      ['POST', API_PATHS.scheduleRun(id), { force: false }, 'application/json'],
      ['POST', API_PATHS.scheduleRun(id), { force: true }, 'application/json'],
    ]);
  });

  it('run now refused: 409 previous_run_open is an ApiRequestError with that code', async () => {
    const { fetch } = recordingFetch(() =>
      json(409, { error: { code: 'previous_run_open', message: 'the last run is still open' } }),
    );
    await expect(
      createHttpApi({ fetch }).runScheduleNow('e5000000-0000-4000-8000-000000000001'),
    ).rejects.toMatchObject({ status: 409, code: 'previous_run_open' });
  });

  it('throws ApiRequestError with the ApiError code and message', async () => {
    const { fetch } = recordingFetch(() =>
      json(409, { error: { code: 'input_already_answered', message: 'already answered' } }),
    );
    const err = await createHttpApi({ fetch })
      .answer(SESSION, { input_request_id: INPUT, answer: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err).toMatchObject({ status: 409, code: 'input_already_answered' });
    expect((err as Error).message).toBe('already answered');
  });

  it('maps a non-ApiError failure (proxy down) to an ApiRequestError by status', async () => {
    const { fetch } = recordingFetch(
      () => new Response('<html>Bad Gateway</html>', { status: 502, statusText: 'Bad Gateway' }),
    );
    const err = await createHttpApi({ fetch })
      .getBoard()
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 502, code: 'internal' });
    expect((err as Error).message).toMatch(/GET \/api\/board failed: HTTP 502/);
  });

  it('rejects a 2xx body that does not match the frozen DTO', async () => {
    const { fetch } = recordingFetch(() => json(200, { columns: {} }));
    await expect(createHttpApi({ fetch }).getBoard()).rejects.toThrow(/API contract/);
  });
});

describe('createHttpApi board stream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resumes from last_event_id, reconnects with backoff from the last delivered id', async () => {
    const es = sources();
    const api = createHttpApi({
      baseUrl: 'http://orch',
      eventSource: es.factory,
      backoff: { initialMs: 100, maxMs: 350, factor: 2 },
    });
    const got: number[] = [];
    const errors: unknown[] = [];
    let opens = 0;
    const stop = api.streamBoard(41, {
      onEvent: (e) => got.push(e.id),
      onError: (e) => errors.push(e),
      onOpen: () => opens++,
    });
    expect(es.all).toHaveLength(1);
    expect(es.last().url).toBe('http://orch/api/stream/board?last_event_id=41');

    es.last().open();
    es.last().emit('card.upserted', ev('card.upserted', 42));
    es.last().emit('session.status', ev('session.status', 43));
    es.last().emit('card.badge', ev('card.badge', 44));
    expect(got).toEqual([42, 43, 44]);

    // Drop: closed at once (no browser auto-retry), reopened after 100ms from id 44.
    const first = es.last();
    first.fail();
    expect(first.closed).toBe(true);
    expect(errors.at(-1)).toBeInstanceOf(StreamDisconnectedError);
    await vi.advanceTimersByTimeAsync(99);
    expect(es.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(es.all).toHaveLength(2);
    expect(es.last().url).toBe('http://orch/api/stream/board?last_event_id=44');

    // Failing again before open: 200ms, then 350 (cap), then 350.
    es.last().fail();
    await vi.advanceTimersByTimeAsync(199);
    expect(es.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(es.all).toHaveLength(3);
    es.last().fail();
    await vi.advanceTimersByTimeAsync(350);
    expect(es.all).toHaveLength(4);

    // Connected: the replay overlaps what was delivered; duplicates are dropped.
    es.last().open();
    expect(opens).toBe(2);
    es.last().emit('session.status', ev('session.status', 43));
    es.last().emit('card.badge', ev('card.badge', 44));
    es.last().emit('input.requested', ev('input.requested', 45));
    expect(got).toEqual([42, 43, 44, 45]);

    // Backoff reset by the successful open.
    es.last().fail();
    await vi.advanceTimersByTimeAsync(100);
    expect(es.all).toHaveLength(5);
    expect(es.last().url).toBe('http://orch/api/stream/board?last_event_id=45');

    // Late events from a closed source are ignored; stop cancels everything.
    es.all[0]!.emit('card.badge', ev('card.badge', 99));
    expect(got).toEqual([42, 43, 44, 45]);
    stop();
    expect(es.last().closed).toBe(true);
    es.last().fail();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(es.all).toHaveLength(5);
  });

  it('stop() during a pending reconnect cancels it', async () => {
    const es = sources();
    const api = createHttpApi({ eventSource: es.factory, backoff: { initialMs: 50 } });
    const stop = api.streamBoard(0, { onEvent: () => undefined });
    es.last().fail();
    stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(es.all).toHaveLength(1);
  });

  it('reports a malformed event instead of delivering it', () => {
    const es = sources();
    const api = createHttpApi({ eventSource: es.factory });
    const got: BoardSseEvent[] = [];
    const errors: unknown[] = [];
    api.streamBoard(0, { onEvent: (e) => got.push(e), onError: (e) => errors.push(e) });
    es.last().emit('card.moved', { type: 'card.moved', id: 1 });
    expect(got).toEqual([]);
    expect(String(errors[0])).toMatch(/malformed card.moved/);
  });
});

describe('createHttpApi output stream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens one stream per session and drops the ring replay on reconnect', async () => {
    const es = sources();
    const api = createHttpApi({ eventSource: es.factory, backoff: { initialMs: 10 } });
    const a: OutputChunk[] = [];
    const b: OutputChunk[] = [];
    const stopA = api.streamOutput(SESSION, { onEvent: (c) => a.push(c) });
    const other = '11111111-2222-4333-8444-555555555555';
    const stopB = api.streamOutput(other, { onEvent: (c) => b.push(c) });
    expect(es.all.map((s) => s.url)).toEqual([
      `/api/stream/sessions/${SESSION}/output`,
      `/api/stream/sessions/${other}/output`,
    ]);
    const chunk = (seq: number) => ({ ...OUTPUT_CHUNK_FIXTURE, seq, text: `line ${seq}\n` });
    const srcA = es.all[0]!;
    srcA.emit('output', chunk(0));
    srcA.emit('output', chunk(1));
    srcA.fail();
    await vi.advanceTimersByTimeAsync(10);
    const srcA2 = es.last();
    expect(srcA2.url).toBe(`/api/stream/sessions/${SESSION}/output`);
    // The new connection starts with the ring snapshot (0, 1) again.
    srcA2.emit('output', chunk(0));
    srcA2.emit('output', chunk(1));
    srcA2.emit('output', chunk(2));
    expect(a.map((c) => c.seq)).toEqual([0, 1, 2]);
    expect(b).toEqual([]);
    stopA();
    stopB();
    expect(es.all.every((s) => s.closed)).toBe(true);
  });
});

describe('backoffDelay', () => {
  it('grows exponentially to the cap', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => backoffDelay(n))).toEqual([
      500, 1000, 2000, 4000, 8000, 15000, 15000,
    ]);
  });
});

describe('createHttpApi machines (M2-T11)', () => {
  it('maps the machines calls to their routes, methods and bodies, parsed by contract', async () => {
    const { calls, fetch } = recordingFetch(({ url, method }) => {
      if (url.endsWith(API_PATHS.machineEnrollmentTokens)) {
        return json(201, ENROLLMENT_TOKEN_CREATED_FIXTURE);
      }
      if (method === 'GET' && url.endsWith(API_PATHS.machines)) {
        return json(200, [MACHINE_ROW_FIXTURES.online, MACHINE_ROW_FIXTURES.revoked]);
      }
      if (method === 'GET') return json(200, MACHINE_DETAIL_FIXTURE);
      if (method === 'PATCH') return json(200, { ...MACHINE_ROW_FIXTURES.online, name: 'Work' });
      return json(200, { ok: true });
    });
    const api = createHttpApi({ fetch });
    const id = MACHINE_ROW_FIXTURES.online.id;

    expect(await api.listMachines()).toEqual([
      MACHINE_ROW_FIXTURES.online,
      MACHINE_ROW_FIXTURES.revoked,
    ]);
    expect(await api.getMachine(id)).toEqual(MACHINE_DETAIL_FIXTURE);
    expect((await api.renameMachine(id, { name: 'Work' })).name).toBe('Work');
    expect(await api.revokeMachine(id)).toEqual({ ok: true });
    expect(await api.createEnrollmentToken()).toEqual(ENROLLMENT_TOKEN_CREATED_FIXTURE);

    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', API_PATHS.machines, undefined],
      ['GET', API_PATHS.machine(id), undefined],
      ['PATCH', API_PATHS.machine(id), { name: 'Work' }],
      ['POST', API_PATHS.machineRevoke(id), {}],
      ['POST', API_PATHS.machineEnrollmentTokens, {}],
    ]);
  });

  it('UX-13b FR-3: listTeam GETs /api/team and checks the contract', async () => {
    const team = [
      {
        name: 'Ada',
        hired_at: '2026-10-01T09:00:00.000Z',
        last_assigned_at: null,
        active_ticket_id: null,
      },
    ];
    const { fetch, calls } = recordingFetch(() => json(200, team));
    expect(await createHttpApi({ fetch }).listTeam()).toEqual(team);
    expect(calls.map((c) => [c.method, c.url])).toEqual([['GET', API_PATHS.team]]);
    const bad = recordingFetch(() => json(200, [{ name: 'Ada' }]));
    await expect(createHttpApi({ fetch: bad.fetch }).listTeam()).rejects.toThrow(/API contract/);
  });

  it('rejects a machine detail that breaks the contract', async () => {
    const { fetch } = recordingFetch(() => json(200, { ...MACHINE_DETAIL_FIXTURE, repos: null }));
    await expect(createHttpApi({ fetch }).getMachine('x')).rejects.toThrow(/API contract/);
  });
});

describe('createHttpApi searchTickets (UXR-85)', () => {
  it('sends q, status, limit and cursor as the query, parsed by contract', async () => {
    const page = { tickets: [], next_cursor: null, total: 0 };
    const { calls, fetch } = recordingFetch(() => json(200, page));
    const api = createHttpApi({ baseUrl: 'http://orch:7400/', fetch });

    expect(await api.searchTickets()).toEqual(page);
    await api.searchTickets({ q: ' login ', status: ['done', 'cancelled'], limit: 5, cursor: 10 });
    await api.searchTickets({ q: '   ' });

    expect(calls.map((c) => c.url)).toEqual([
      'http://orch:7400/api/tickets',
      'http://orch:7400/api/tickets?q=login&status=done%2Ccancelled&limit=5&cursor=10',
      'http://orch:7400/api/tickets',
    ]);
  });
});

describe('createHttpApi getBoardColumnPage (board paging)', () => {
  it('asks for the page after the cursor, the column id escaped, parsed by contract', async () => {
    const page = {
      column: 'done',
      cards: [],
      next_cursor: null,
      total: 3,
      remaining: 0,
      last_event_id: 9,
    };
    const { calls, fetch } = recordingFetch(() => json(200, page));
    const api = createHttpApi({ baseUrl: 'http://orch:7400/', fetch });
    const cursor = '2026-12-01T10:00:00.000Z~00000000-0000-4000-8000-000000000001';

    expect(await api.getBoardColumnPage('done', cursor)).toEqual(page);
    await api.getBoardColumnPage('a/b', cursor, 10);

    expect(calls.map((c) => c.url)).toEqual([
      `http://orch:7400/api/board/columns/done?${new URLSearchParams({ cursor }).toString()}`,
      `http://orch:7400/api/board/columns/a%2Fb?${new URLSearchParams({ cursor }).toString()}&limit=10`,
    ]);
  });

  it('rejects a page that breaks the contract', async () => {
    const { fetch } = recordingFetch(() => json(200, { column: 'done', cards: [] }));
    await expect(createHttpApi({ fetch }).getBoardColumnPage('done', 'c')).rejects.toThrow(
      /API contract/,
    );
  });
});
