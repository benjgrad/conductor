import type { ScheduleDto } from '@conductor/shared';
import { describe, expect, it } from 'vitest';
import { changedFields, draftOf, draftPrecheck } from './ScheduleSheet.js';

// ADR-0050: the sheet's pre-check fields (pure helpers; SchedulesPage.test covers the sheet).
const dto = (over: Partial<ScheduleDto> = {}): ScheduleDto => ({
  id: '00000000-0000-4000-8000-000000000001',
  name: 'PR comments',
  cron: '0 9 * * 1-5',
  timezone: 'UTC',
  enabled: true,
  title: 'Answer PR comments',
  body: 'Answer them.',
  repo: 'github.com/acme/app',
  workflow_id: 'routine',
  kind: 'work',
  priority: 3,
  required_tags: [],
  machine_ids: null,
  next_run_at: null,
  next_runs: [],
  last_run_at: null,
  last_ticket: null,
  last_skipped_at: null,
  last_skip_reason: null,
  precheck: null,
  last_precheck_at: null,
  last_precheck_error: null,
  precheck_failures: 0,
  model: null,
  created_by: null,
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-01T00:00:00.000Z',
  ...over,
});

describe('pre-check in the schedule sheet (ADR-0050)', () => {
  it('off by default; on with a command makes a pre-check', () => {
    const d = draftOf(dto());
    expect(d.precheckOn).toBe(false);
    expect(draftPrecheck(d)).toEqual({ ok: true, value: null });
    expect(draftPrecheck({ ...d, precheckOn: true, precheckCmd: ' ./check.sh ' })).toEqual({
      ok: true,
      value: { cmd: './check.sh', timeout: '60s', dedupe: true },
    });
  });

  it('refuses an empty command or a timeout over 2 minutes', () => {
    const d = { ...draftOf(dto()), precheckOn: true };
    expect(draftPrecheck(d)).toMatchObject({ ok: false, message: 'A pre-check needs a command.' });
    expect(draftPrecheck({ ...d, precheckCmd: 'x', precheckTimeout: '5m' })).toMatchObject({
      ok: false,
    });
  });

  it('an edit sends the pre-check only when it changed, and null to remove it', () => {
    const pc = { cmd: './check.sh', timeout: '60s', dedupe: true };
    const s = dto({ precheck: pc });
    const d = draftOf(s);
    expect(d).toMatchObject({ precheckOn: true, precheckCmd: './check.sh' });
    expect(changedFields(s, d, s.body).precheck).toBeUndefined();
    expect(changedFields(s, { ...d, precheckDedupe: false }, s.body).precheck).toEqual({
      ...pc,
      dedupe: false,
    });
    expect(changedFields(s, { ...d, precheckOn: false }, s.body).precheck).toBeNull();
  });
});
