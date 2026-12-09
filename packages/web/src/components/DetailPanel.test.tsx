// @vitest-environment jsdom
import {
  BOARD_CARD_FIXTURE,
  type AnswerInputRequest,
  type BoardCard,
  type InputRequestDto,
  type OutputChunk,
  type ReopenSessionRequest,
  type SendMessageRequest,
  type SessionDetail,
} from '@conductor/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiRequestError, type CancelSessionRequest } from '../api/client.js';
import { SEED_IDS } from '../api/mock-data.js';
import { createMockApi } from '../api/mock.js';
import { App } from '../App.js';
import { AgentAvatar, agentName, AGENT_NAMES, avatarTraits, cardAgent } from './agent-identity.js';
import { Board } from './Board.js';
import { COMPOSER_HINT, FINE_POINTER_QUERY } from './Composer.js';
import { INTERRUPT_ECHO_MARK } from '@conductor/shared';
import { ContextView } from './ContextView.js';
import { OutputLog } from './OutputLog.js';
import { implementerReport } from './review-fixture.js';

afterEach(() => {
  cleanup();
  // UX-7: the Details sections' open state is per session in localStorage; don't leak it.
  localStorage.clear();
});

async function setup(title: string, patch?: (api: ReturnType<typeof createMockApi>) => void) {
  const api = createMockApi({ replyDelayMs: 0 });
  patch?.(api);
  const calls = {
    messages: [] as [string, SendMessageRequest][],
    answers: [] as [string, AnswerInputRequest][],
    cancels: [] as [string, CancelSessionRequest | undefined][],
    reopens: [] as [string, ReopenSessionRequest][],
  };
  const reopen = api.reopen.bind(api);
  api.reopen = (sid, req) => {
    calls.reopens.push([sid, req]);
    return reopen(sid, req);
  };
  const sendMessage = api.sendMessage.bind(api);
  const answer = api.answer.bind(api);
  const cancel = api.cancel.bind(api);
  api.sendMessage = (sid, req) => {
    calls.messages.push([sid, req]);
    return sendMessage(sid, req);
  };
  api.answer = (sid, req) => {
    calls.answers.push([sid, req]);
    return answer(sid, req);
  };
  api.cancel = (sid, req) => {
    calls.cancels.push([sid, req]);
    return cancel(sid, req);
  };
  render(<App api={api} />);
  fireEvent.click(await screen.findByRole('button', { name: title }));
  const el = await screen.findByRole('complementary', { name: 'Session detail' });
  const panel = within(el);
  await panel.findByRole('log');
  return { api, calls, panel };
}

const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });
const enter = (box: HTMLElement, opts: { shiftKey?: boolean } = {}) =>
  fireEvent.keyDown(box, { key: 'Enter', ...opts });

describe('history from the transcript (ADR-0008)', () => {
  it('loads the transcript into an empty Messages tab', async () => {
    const { panel } = await setup('Rename user.fullname');
    expect(
      await panel.findByText("History loaded from Claude's transcript on mbp-ben"),
    ).toBeTruthy();
    expect(panel.getByText('Renamed the field in 2 files and committed.')).toBeTruthy();
  });

  it('says so when the machine is offline', async () => {
    const { panel } = await setup('Rename user.fullname', (api) => {
      api.getTranscript = () =>
        Promise.reject(new ApiRequestError(503, 'machine_offline', 'machine mbp-ben is offline'));
    });
    expect(await panel.findByText('History unavailable: mbp-ben is offline')).toBeTruthy();
  });

  it('says so when there is no transcript, and never fetches for a session with output', async () => {
    let fetched: string[] = [];
    const { panel } = await setup('Rename user.fullname', (api) => {
      const get = api.getTranscript.bind(api);
      api.getTranscript = (sid) => {
        fetched.push(sid);
        return sid === SEED_IDS.done.session
          ? Promise.reject(new ApiRequestError(404, 'no_transcript', 'none'))
          : get(sid);
      };
    });
    expect(await panel.findByText('No transcript found')).toBeTruthy();
    expect(fetched).toEqual([SEED_IDS.done.session]);
    cleanup();
    fetched = [];
    await setup('Add pagination to /orders', (api) => {
      api.getTranscript = (sid) => {
        fetched.push(sid);
        return Promise.reject(new Error('unexpected'));
      };
    });
    expect(fetched).toEqual([]);
  });

  it('fills in the start of the conversation when the ring no longer reaches it', async () => {
    const fetched: string[] = [];
    let first = '';
    const { panel } = await setup('Add pagination to /orders', (api) => {
      const getSession = api.getSession.bind(api);
      api.getSession = async (sid) => {
        const d = await getSession(sid);
        const recent = d.recent_output.map((c) => ({ ...c, stream: 'assistant' as const }));
        first = recent[0]!.ts;
        return { ...d, recent_output: recent, output_complete: false };
      };
      api.getTranscript = (sid) => {
        fetched.push(sid);
        const at = (ms: number) => new Date(Date.parse(first) + ms).toISOString();
        const chunk = (stream: OutputChunk['stream'], text: string, ts: string) => ({
          session_id: sid,
          seq: 0,
          stream,
          text,
          ts,
        });
        return Promise.resolve({
          machine_id: 'mbp-ben',
          truncated: false,
          chunks: [
            chunk(
              'assistant',
              'Earlier: read the orders handler before the checks ran.',
              at(-60_000),
            ),
            // Also in the ring: not shown twice.
            chunk('assistant', 'Only in the ring window.', at(0)),
          ],
        });
      };
    });
    expect(
      await panel.findByText('Earlier: read the orders handler before the checks ran.'),
    ).toBeTruthy();
    expect(panel.queryByText('Only in the ring window.')).toBeNull();
    expect(fetched).toHaveLength(1);
  });
});

describe('Brief (UX-2)', () => {
  type Panel = Awaited<ReturnType<typeof setup>>['panel'];
  const briefButton = (panel: Panel) =>
    within(panel.getByRole('group', { name: 'Ticket' })).getByRole('button', { name: /^Brief/ });
  /** The Brief button in the tab row opens the brief in a sheet. */
  const briefOf = (panel: Panel) => {
    fireEvent.click(briefButton(panel));
    return panel.getByRole('dialog', { name: 'Brief' });
  };

  it('the Brief button opens the goal and FR list from ticket_body; nothing above the chat', async () => {
    const fetched: string[] = [];
    const { panel } = await setup('Add pagination to /orders', (api) => {
      api.getTranscript = (sid) => {
        fetched.push(sid);
        return Promise.reject(new Error('unexpected'));
      };
    });
    expect(panel.queryByRole('region', { name: 'Brief' })).toBeNull();
    const brief = briefOf(panel);
    expect(briefButton(panel).getAttribute('aria-expanded')).toBe('true');
    expect(within(brief).getByText(/^Anyone opening a session sees/)).toBeTruthy();
    expect(
      within(within(brief).getByRole('list', { name: 'Functional' })).getAllByRole('listitem'),
    ).toHaveLength(5);
    expect(fetched).toEqual([]); // ticket_body is there: no transcript fetch
  });

  it('an older server (no ticket_body): the brief comes from the transcript prompt, one fetch', async () => {
    const fetched: string[] = [];
    const { panel } = await setup('Rename user.fullname', (api) => {
      const get = api.getTranscript.bind(api);
      api.getTranscript = (sid) => {
        fetched.push(sid);
        return get(sid);
      };
    });
    const brief = briefOf(panel);
    expect(await within(brief).findByText(/Rename the field to/)).toBeTruthy();
    expect(
      within(brief).getByText('No recognised sections: showing the ticket as written'),
    ).toBeTruthy();
    fireEvent.click(within(brief).getByRole('button', { name: /View prompt/ }));
    expect(within(brief).getByLabelText('Initial prompt').textContent).toMatch(
      /^# Ticket: Rename user\.fullname\n\nRename the field/,
    );
    expect(fetched).toEqual([SEED_IDS.done.session]);
  });

  it('no ticket_body and the machine offline: brief unavailable, with the reason', async () => {
    const { panel } = await setup('Add pagination to /orders', (api) => {
      const get = api.getSession.bind(api);
      api.getSession = async (sid) => {
        const older = await get(sid);
        delete older.ticket_body;
        return older;
      };
      api.getTranscript = () =>
        Promise.reject(new ApiRequestError(503, 'machine_offline', 'machine mbp-ben is offline'));
    });
    const brief = briefOf(panel);
    expect(await within(brief).findByText('brief unavailable: mbp-ben is offline')).toBeTruthy();
    fireEvent.click(within(brief).getByRole('button', { name: /View prompt/ }));
    expect(within(brief).getByText('prompt unavailable: mbp-ben is offline')).toBeTruthy();
  });

  it('View prompt fetches the transcript on demand when ticket_body is there', async () => {
    const fetched: string[] = [];
    const { panel } = await setup('Add pagination to /orders', (api) => {
      api.getTranscript = (sid) => {
        fetched.push(sid);
        return Promise.resolve({
          machine_id: 'mbp-ben',
          truncated: true,
          chunks: [],
        });
      };
    });
    const brief = briefOf(panel);
    fireEvent.click(within(brief).getByRole('button', { name: /View prompt/ }));
    expect(
      await within(brief).findByText(
        'prompt unavailable: the transcript no longer reaches the first prompt',
      ),
    ).toBeTruthy();
    expect(fetched).toEqual([SEED_IDS.running.session]);
  });

  it('NFR-4: 2,000 thread entries render with the Brief in place', async () => {
    const { api, panel } = await setup('Add pagination to /orders');
    const sid = SEED_IDS.running.session;
    const t0 = performance.now();
    act(() => {
      for (let i = 0; i < 2000; i++)
        api.pushOutput(sid, `line ${i}\n`, i % 2 ? 'stdout' : 'stderr');
    });
    const ms = performance.now() - t0;
    // UX-6: command output is one collapsed "Check output" row; expand it.
    fireEvent.click(panel.getAllByRole('button', { name: /Check output · Command/ }).at(-1)!);
    expect(panel.getByText(/line 1999/)).toBeTruthy();
    expect(briefButton(panel)).toBeTruthy();
    // Generous for jsdom (a browser is far faster); catches an accidental quadratic render.
    expect(ms).toBeLessThan(5000);
  });
});

describe('session panel tabs', () => {
  it('opens on Messages and switches to Details by click and by arrow keys', async () => {
    const { panel } = await setup('Add pagination to /orders');
    const messages = panel.getByRole('tab', { name: 'Messages' });
    const details = panel.getByRole('tab', { name: 'Details' });
    expect(messages.getAttribute('aria-selected')).toBe('true');
    expect(panel.getByRole('tabpanel').contains(panel.getByRole('log'))).toBe(true);

    fireEvent.click(details);
    expect(details.getAttribute('aria-selected')).toBe('true');
    expect(panel.queryByRole('log')).toBeNull(); // hidden with its tab
    // UX-7: the agent card is under Technical details, collapsed.
    expect(panel.queryByRole('region', { name: 'Agent' })).toBeNull();
    fireEvent.click(panel.getByRole('button', { name: /^Technical details/ }));
    expect(panel.getByRole('region', { name: 'Agent' })).toBeTruthy();

    fireEvent.keyDown(details, { key: 'ArrowLeft' });
    expect(messages.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(messages);
    fireEvent.keyDown(messages, { key: 'ArrowRight' });
    expect(details.getAttribute('aria-selected')).toBe('true');
  });

  it('the Links tab is the third, reached by the keys too, and lists the session where it runs', async () => {
    const { panel } = await setup('Add pagination to /orders');
    const messages = panel.getByRole('tab', { name: 'Messages' });
    const links = panel.getByRole('tab', { name: 'Links' });
    fireEvent.keyDown(messages, { key: 'End' });
    expect(links.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(links);
    expect(panel.getByRole('region', { name: 'Where it runs' })).toBeTruthy();
    fireEvent.keyDown(links, { key: 'ArrowRight' });
    expect(messages.getAttribute('aria-selected')).toBe('true');
  });

  it('header and Details show the stored agent_name (UX-13b)', async () => {
    const { panel } = await setup('Add pagination to /orders', (api) => {
      const getSession = api.getSession.bind(api);
      api.getSession = async (sid) => {
        const d = await getSession(sid);
        return { ...d, card: { ...d.card, agent_name: 'Morgan' }, agent_name: 'Morgan' };
      };
    });
    await waitFor(() =>
      expect(panel.getByRole('heading', { level: 2 }).parentElement?.textContent).toContain(
        'Morgan',
      ),
    );
    fireEvent.click(panel.getByRole('tab', { name: 'Details' }));
    fireEvent.click(panel.getByRole('button', { name: /^Technical details/ }));
    const agent = within(panel.getByRole('region', { name: 'Agent' }));
    expect(agent.getByRole('img', { name: "Morgan's avatar" })).toBeTruthy();
    expect(agent.getByText('Morgan')).toBeTruthy();
  });

  it('header shows the agent name; Details shows avatar, machine and session', async () => {
    const { panel } = await setup('Add pagination to /orders');
    const name = agentName(SEED_IDS.running.ticket);
    expect(panel.getByRole('heading', { level: 2 }).parentElement?.textContent).toContain(name);
    fireEvent.click(panel.getByRole('tab', { name: 'Details' }));
    fireEvent.click(panel.getByRole('button', { name: /^Technical details/ }));
    const agent = within(panel.getByRole('region', { name: 'Agent' }));
    expect(agent.getByRole('img', { name: `${name}'s avatar` }).tagName.toLowerCase()).toBe('svg');
    expect(agent.getByText('Claude Code agent')).toBeTruthy();
    expect(await agent.findByText('bens-macbook-pro.local')).toBeTruthy();
    expect(agent.getByText(SEED_IDS.running.session)).toBeTruthy();
  });
});

describe('ADR-0048: Pause / Resume', () => {
  it('pauses a running ticket from its Actions and resumes it', async () => {
    const { api, panel } = await setup('Add pagination to /orders');
    fireEvent.click(panel.getByRole('tab', { name: 'Details' }));
    const actions = () => within(panel.getByRole('region', { name: 'Actions' }));
    fireEvent.click(await actions().findByRole('button', { name: 'Pause' }));
    await actions().findByRole('button', { name: 'Resume' });
    expect(actions().getByText(/Paused: nothing runs/)).toBeTruthy();
    const card = () =>
      api
        .getBoard()
        .then((b) =>
          b.columns.flatMap((c) => c.cards).find((c) => c.session_id === SEED_IDS.running.session),
        );
    expect(await card()).toMatchObject({ status: 'paused', badges: ['paused'] });
    // The board card stays in its column, badged.
    await waitFor(() => expect(document.querySelector('.card .badge-paused')).not.toBeNull());
    fireEvent.click(actions().getByRole('button', { name: 'Resume' }));
    await actions().findByRole('button', { name: 'Pause' });
    expect(await card()).toMatchObject({ status: 'running', badges: [] });
  });
});

describe('composer', () => {
  it('Enter sends a message to a running agent; Shift+Enter does not', async () => {
    const { calls, panel } = await setup('Add pagination to /orders');
    const box = panel.getByLabelText('Message');
    type(box, 'use cursor pagination');
    enter(box, { shiftKey: true });
    expect(calls.messages).toEqual([]);
    enter(box);
    await waitFor(() =>
      expect(calls.messages).toEqual([
        [SEED_IDS.running.session, { text: 'use cursor pagination' }],
      ]),
    );
    // The orchestrator echoes it as a `user` chunk: rendered as the human's turn.
    // (The card's seeded history already has one, sent via MCP: this one is the last.)
    await waitFor(() =>
      expect(panel.getAllByRole('group', { name: 'Your message' }).at(-1)?.textContent).toBe(
        'Youuse cursor pagination',
      ),
    );
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(''));
    // The mock agent replies.
    expect(await panel.findByText(/take that into account/)).toBeTruthy();
  });

  it('ADR-0049: Interrupt & send (button or Ctrl+Shift+Enter) sends with interrupt: true', async () => {
    const { calls, panel } = await setup('Add pagination to /orders');
    const box = panel.getByLabelText('Message');
    const stop = panel.getByRole<HTMLButtonElement>('button', { name: 'Interrupt & send' });
    expect(stop.disabled).toBe(true); // nothing typed yet
    type(box, 'stop, wrong branch');
    fireEvent.click(stop);
    await waitFor(() =>
      expect(calls.messages).toEqual([
        [SEED_IDS.running.session, { text: 'stop, wrong branch', interrupt: true }],
      ]),
    );
    // The echo is marked, so the thread shows the agent was interrupted.
    await waitFor(() =>
      expect(panel.getAllByRole('group', { name: 'Your message' }).at(-1)?.textContent).toBe(
        `You${INTERRUPT_ECHO_MARK} stop, wrong branch`,
      ),
    );
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(''));
    type(box, 'and rebase');
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true, ctrlKey: true });
    await waitFor(() => expect(calls.messages).toHaveLength(2));
    expect(calls.messages[1]).toEqual([
      SEED_IDS.running.session,
      { text: 'and rebase', interrupt: true },
    ]);
    // A slash command is never an interrupt.
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(''));
    type(box, '/context');
    expect(stop.disabled).toBe(true);
  });

  it('ADR-0049: no Interrupt & send while answering a question', async () => {
    const { panel } = await setup('Add audit log table');
    expect(panel.queryByRole('button', { name: 'Interrupt & send' })).toBeNull();
  });

  it('keeps the text and shows the error inline when sending fails', async () => {
    const { api, panel } = await setup('Add pagination to /orders');
    api.sendMessage = () => Promise.reject(new Error('boom'));
    const box = panel.getByLabelText('Message');
    type(box, 'hello');
    enter(box);
    expect((await panel.findByRole('alert')).textContent).toBe('boom');
    expect((box as HTMLTextAreaElement).value).toBe('hello');
  });

  it('answers the open input request instead of messaging', async () => {
    const { calls, panel } = await setup('Add audit log table');
    const box = panel.getByLabelText('Answer');
    type(box, 'Postgres 16');
    enter(box);
    await waitFor(() => expect(calls.answers).toHaveLength(1));
    expect(calls.answers[0]).toEqual([
      SEED_IDS.askNewer.session,
      { input_request_id: SEED_IDS.askNewer.input, answer: 'Postgres 16' },
    ]);
    expect(calls.messages).toEqual([]);
    // The orchestrator appends the answer as a `user` chunk: it shows in the thread.
    const log = panel.getByRole('log');
    await waitFor(() =>
      expect(
        [...log.querySelectorAll('.user-msg .user-text')].map((el) => el.textContent),
      ).toContain('Postgres 16'),
    );
  });

  it('is disabled with a reason when the session is lost', async () => {
    const { panel } = await setup('Upgrade webpack');
    const box = panel.getByLabelText<HTMLTextAreaElement>('Message');
    expect(box.disabled).toBe(true);
    expect(panel.getByText('Session finished')).toBeTruthy();
    expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
    // FR-3: the reason is shown once (not in the placeholder too), and is the box's description.
    expect(box.placeholder).toBe('');
    expect(document.getElementById(box.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Session finished',
    );
  });

  it('shows the Enter / Shift+Enter hint only on a fine pointer (FR-3)', async () => {
    const coarse = await setup('Add audit log table');
    expect(coarse.panel.queryByText(COMPOSER_HINT)).toBeNull();
    cleanup();
    const before = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query === FINE_POINTER_QUERY,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }),
    });
    try {
      const fine = await setup('Add audit log table');
      expect(fine.panel.getByText(COMPOSER_HINT)).toBeTruthy();
      const box = fine.panel.getByLabelText<HTMLTextAreaElement>('Answer');
      expect(box.placeholder).not.toMatch(/Enter/);
    } finally {
      if (before) Object.defineProperty(window, 'matchMedia', before);
      else delete (window as { matchMedia?: unknown }).matchMedia;
    }
  });

  it('reopens a done ticket with the same agent and switches to the new session (ADR-0008)', async () => {
    const { calls, panel } = await setup('Rename user.fullname');
    const name = agentName(SEED_IDS.done.ticket);
    const box = panel.getByLabelText<HTMLTextAreaElement>('Reopen with a message');
    expect(box.placeholder).toBe(`Ask ${name} to change something…`);
    const button = panel.getByRole<HTMLButtonElement>('button', { name: 'Reopen' });
    expect(button.disabled).toBe(true);
    type(box, 'Also rename it in the docs');
    fireEvent.click(button);
    await waitFor(() =>
      expect(calls.reopens).toEqual([
        [SEED_IDS.done.session, { text: 'Also rename it in the docs' }],
      ]),
    );
    // The panel (re-keyed by session) now shows the new, running session of the same ticket:
    // the composer messages the live agent, and the human's message is in the chat.
    const now = within(await screen.findByRole('complementary', { name: 'Session detail' }));
    const message = await now.findByLabelText<HTMLTextAreaElement>('Message');
    expect(message.placeholder).toBe(`Message ${name}… (/ for commands)`);
    expect(await now.findByText('Also rename it in the docs')).toBeTruthy();
    // UXR-40: one chip, the state's title, styled by the (running) status.
    const head = (
      await screen.findByRole('complementary', { name: 'Session detail' })
    ).querySelector('.detail-head')!;
    await waitFor(() => expect(head.querySelector('.chip.status-running')).not.toBeNull());
    expect(head.querySelectorAll('.chip.status')).toHaveLength(1);
    expect(head.querySelector('.chip.status')!.textContent).not.toMatch(/_|^running$/);
    expect(now.getByRole('heading', { level: 2, name: 'Rename user.fullname' })).toBeTruthy();
  });

  it('/help explains reopening', async () => {
    const { panel } = await setup('Rename user.fullname');
    const box = panel.getByLabelText<HTMLTextAreaElement>('Reopen with a message');
    type(box, '/help');
    enter(box);
    const help = panel.getByRole('region', { name: 'Commands' });
    expect(within(help).getByText(/the same\s+agent picks the ticket up again/)).toBeTruthy();
  });

  it('keeps the draft when a question arrives mid-typing, and Send then answers it', async () => {
    const { api, calls, panel } = await setup('Add pagination to /orders');
    const box = panel.getByLabelText<HTMLTextAreaElement>('Message');
    type(box, 'half-written thought');
    let inputId = '';
    act(() => {
      inputId = api.requestInput(SEED_IDS.running.session, 'agent_question', 'Offset or cursor?');
    });
    // The question arrives through the board stream and a session refetch: under a loaded
    // full-suite run that can outlast findByText's default 1 s, so wait longer.
    await panel.findByText('Offset or cursor?', undefined, { timeout: 5000 });
    const answerBox = panel.getByLabelText<HTMLTextAreaElement>('Answer');
    expect(answerBox).toBe(box); // same element, not remounted
    expect(answerBox.value).toBe('half-written thought');
    enter(answerBox);
    await waitFor(() =>
      expect(calls.answers).toEqual([
        [SEED_IDS.running.session, { input_request_id: inputId, answer: 'half-written thought' }],
      ]),
    );
    expect(calls.messages).toEqual([]);
  });

  it('Enter while an IME composition is active does not send', async () => {
    const { calls, panel } = await setup('Add pagination to /orders');
    const box = panel.getByLabelText('Message');
    type(box, 'こんにちは');
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(calls.messages).toEqual([]);
    expect((box as HTMLTextAreaElement).value).toBe('こんにちは');
  });

  it('a double Enter sends once', async () => {
    const { api, calls, panel } = await setup('Add pagination to /orders');
    let release: () => void = () => undefined;
    api.sendMessage = (sid, req) => {
      calls.messages.push([sid, req]);
      return new Promise((resolve) => {
        release = () => resolve({ ok: true });
      });
    };
    const box = panel.getByLabelText('Message');
    type(box, 'once');
    enter(box);
    enter(box);
    expect(calls.messages).toHaveLength(1);
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(''));
    expect(calls.messages).toHaveLength(1);
  });

  it('is disabled when the running step is a command, not an agent', async () => {
    const { panel } = await setup('Migrate settings page to new form lib');
    expect(panel.getByLabelText<HTMLTextAreaElement>('Message').disabled).toBe(true);
    expect(panel.getByText(/No agent in this step/)).toBeTruthy();
  });
});

type Panel = Awaited<ReturnType<typeof setup>>['panel'];

describe('slash commands', () => {
  const options = (panel: Panel) =>
    panel.getAllByRole('option').map((o) => o.querySelector('.slash-name')?.textContent);

  it('filters as you type and picks with the keyboard', async () => {
    const { panel } = await setup('Add pagination to /orders');
    const box = panel.getByLabelText('Message');
    expect(box.getAttribute('role')).toBe('combobox');
    expect(box.getAttribute('aria-expanded')).toBe('false');
    type(box, '/');
    expect(box.getAttribute('aria-expanded')).toBe('true');
    expect(box.getAttribute('aria-controls')).toBe(panel.getByRole('listbox').id);
    expect(options(panel)).toEqual(['/cancel', '/details', '/help', '/context', '/compact']);
    expect(panel.getByRole('option', { name: /\/context/ }).textContent).toContain(
      'sent to Claude',
    );
    type(box, '/c');
    expect(options(panel)).toEqual(['/cancel', '/context', '/compact']);
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(panel.getByRole('option', { selected: true }).textContent).toContain('/context');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(panel.queryByRole('listbox')).toBeNull();
    expect(box.getAttribute('aria-expanded')).toBe('false');
  });

  it('Enter on a Claude Code command sends it as a message', async () => {
    const { calls, panel } = await setup('Add pagination to /orders');
    const box = panel.getByLabelText('Message');
    type(box, '/con');
    enter(box);
    await waitFor(() =>
      expect(calls.messages).toEqual([[SEED_IDS.running.session, { text: '/context' }]]),
    );
  });

  it('an unknown /word typed by hand goes to Claude as typed', async () => {
    const { calls, panel } = await setup('Add pagination to /orders');
    const box = panel.getByLabelText('Message');
    type(box, '/todos now');
    enter(box);
    await waitFor(() =>
      expect(calls.messages).toEqual([[SEED_IDS.running.session, { text: '/todos now' }]]),
    );
  });

  it('/cancel asks for confirmation before cancelling', async () => {
    const { calls, panel } = await setup('Add pagination to /orders');
    const box = panel.getByLabelText('Message');
    type(box, '/cancel');
    enter(box);
    const confirm = within(panel.getByRole('group', { name: 'Confirm cancel' }));
    expect(calls.cancels).toEqual([]);
    fireEvent.click(confirm.getByRole('button', { name: 'Keep running' }));
    expect(panel.queryByRole('group', { name: 'Confirm cancel' })).toBeNull();

    type(box, '/cancel');
    enter(box);
    fireEvent.click(
      within(panel.getByRole('group', { name: 'Confirm cancel' })).getByRole('button', {
        name: 'Cancel session',
      }),
    );
    await waitFor(() =>
      expect(calls.cancels).toEqual([[SEED_IDS.running.session, { reason: 'cancelled from UI' }]]),
    );
    expect(calls.messages).toEqual([]);
  });

  it('/details switches to the Details tab; /help lists the commands', async () => {
    const { panel } = await setup('Add pagination to /orders');
    const box = panel.getByLabelText('Message');
    type(box, '/help');
    enter(box);
    const help = within(panel.getByRole('region', { name: 'Commands' }));
    expect(help.getByText('/compact')).toBeTruthy();
    type(box, '/det');
    fireEvent.keyDown(box, { key: 'Tab' });
    const details = panel.getByRole('tab', { name: 'Details' });
    expect(details.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(details);
  });

  it('/retry answers a non-agent request like the Retry quick action', async () => {
    const { calls, panel } = await setup('Fix flaky checkout test');
    const box = panel.getByLabelText('Answer');
    type(box, '/re');
    expect(panel.getByRole('option', { name: /\/retry/ })).toBeTruthy();
    fireEvent.click(panel.getByRole('option', { name: /\/retry/ }));
    await waitFor(() =>
      expect(calls.answers).toEqual([
        [SEED_IDS.askOlder.session, { input_request_id: SEED_IDS.askOlder.input, answer: 'retry' }],
      ]),
    );
  });
});

describe('Messages log', () => {
  let seq = 0;
  const chunk = (stream: OutputChunk['stream'], text: string): OutputChunk => ({
    session_id: SEED_IDS.running.session,
    seq: ++seq,
    stream,
    text,
    ts: '2026-10-23T12:00:00.000Z',
  });

  it('renders a user chunk as the human’s own message', () => {
    const { container } = render(
      <OutputLog
        output={[chunk('assistant', 'Working.'), chunk('user', 'please add tests')]}
        worktree={null}
        variant="chat"
      />,
    );
    const mine = container.querySelector('.user-msg');
    expect(mine?.querySelector('.user-label')?.textContent).toBe('You');
    expect(mine?.querySelector('.user-text')?.textContent).toBe('please add tests');
    expect(container.querySelectorAll('.msg')).toHaveLength(1);
  });

  it('shows "Jump to latest" when scrolled up more than a screen, with a new-entry count', () => {
    const out = [chunk('assistant', 'one'), chunk('assistant', 'two')];
    const { rerender } = render(<OutputLog output={out} worktree={null} variant="chat" />);
    const log = screen.getByRole('log');
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 3000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 500 });

    log.scrollTop = 2400; // 100px from the bottom: no pill
    fireEvent.scroll(log);
    expect(screen.queryByRole('button', { name: /Jump to latest/ })).toBeNull();

    log.scrollTop = 1000; // 1500px up = 3 screens
    fireEvent.scroll(log);
    expect(screen.getByRole('button', { name: /Jump to latest/ })).toBeTruthy();

    rerender(
      <OutputLog
        output={[...out, chunk('assistant', 'three'), chunk('assistant', 'four')]}
        worktree={null}
        variant="chat"
      />,
    );
    // Scrolled away: no auto-scroll, and the pill counts what arrived.
    expect(log.scrollTop).toBe(1000);
    expect(screen.getByRole('button', { name: /Jump to latest/ }).textContent).toContain('2 new');

    fireEvent.click(screen.getByRole('button', { name: /Jump to latest/ }));
    expect(screen.queryByRole('button', { name: /Jump to latest/ })).toBeNull();
  });

  it('the panel variant has no pill', () => {
    render(<OutputLog output={[chunk('assistant', 'x')]} worktree={null} />);
    const log = screen.getByRole('log');
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 3000 });
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 500 });
    log.scrollTop = 0;
    fireEvent.scroll(log);
    expect(screen.queryByRole('button', { name: /Jump to latest/ })).toBeNull();
  });
});

describe('agent identity', () => {
  const ids = Array.from(
    { length: 60 },
    (_, i) => `b2000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  );

  it('is deterministic per ticket id', () => {
    for (const id of ids) {
      expect(agentName(id)).toBe(agentName(id));
      expect(avatarTraits(id)).toEqual(avatarTraits(id));
    }
  });

  describe('cardAgent (UX-13b FR-1)', () => {
    const base = { ticket_id: SEED_IDS.running.ticket, column: 'implement' };

    it('shows the stored teammate, seeded by name', () => {
      expect(cardAgent({ ...base, agent_name: 'Morgan' })).toEqual({
        name: 'Morgan',
        seed: 'Morgan',
      });
      // A queued (requeued) ticket that already has its agent keeps it.
      expect(cardAgent({ ...base, column: 'queued', agent_name: 'Morgan' }).name).toBe('Morgan');
    });

    it("falls back to the session detail's agent_name", () => {
      expect(cardAgent(base, 'Morgan')).toEqual({ name: 'Morgan', seed: 'Morgan' });
    });

    it('a queued ticket with no agent is Unassigned, with no seed', () => {
      expect(cardAgent({ ...base, column: 'queued', agent_name: null })).toEqual({
        name: 'Unassigned',
        seed: null,
      });
    });

    it('a ticket from before UX-13a (null or absent) keeps the old hash name and face', () => {
      const legacy = { name: agentName(base.ticket_id), seed: base.ticket_id };
      expect(cardAgent({ ...base, agent_name: null })).toEqual(legacy);
      expect(cardAgent(base)).toEqual(legacy);
    });
  });

  const cardHtml = (card: BoardCard) => {
    const { container, unmount } = render(
      <Board
        board={{ cards: new Map([[card.ticket_id, card]]), lastEventId: 0 }}
        selectedSessionId={null}
        onSelect={() => undefined}
      />,
    );
    const agent = container.querySelector('.card-agent');
    const out = {
      name: agent?.textContent,
      // The clipPath id comes from useId and differs per render; compare the drawing only.
      svg: agent?.querySelector('svg')?.outerHTML.replace(/(id="|url\(#)[^")]*/g, '$1'),
      traits: avatarTraits(card.ticket_id),
    };
    unmount();
    return out;
  };

  it('shows the stored name, not the hash of the ticket id (NCNG-2630: Morgan, not Siti)', () => {
    const hashed = agentName(SEED_IDS.running.ticket);
    const stored = AGENT_NAMES.find((n) => n !== hashed)!;
    const out = cardHtml({
      ...BOARD_CARD_FIXTURE,
      ticket_id: SEED_IDS.running.ticket,
      column: 'implement',
      agent_name: stored,
    });
    expect(out.name).toBe(stored);
    expect(out.name).not.toContain(hashed);
  });

  it('FR-2: a teammate has the same face on every ticket', () => {
    const morgan = { ...BOARD_CARD_FIXTURE, column: 'implement', agent_name: 'Morgan' };
    const a = cardHtml({ ...morgan, ticket_id: SEED_IDS.running.ticket });
    const b = cardHtml({ ...morgan, ticket_id: SEED_IDS.askOlder.ticket });
    expect(a.name).toBe('Morgan');
    expect(b.name).toBe('Morgan');
    expect(b.svg).toBe(a.svg);
    const siti = cardHtml({ ...morgan, ticket_id: SEED_IDS.askOlder.ticket, agent_name: 'Siti' });
    expect(siti.svg).not.toBe(a.svg);
  });

  it('a queued card with no agent shows Unassigned and the neutral avatar', () => {
    const queued = { ...BOARD_CARD_FIXTURE, column: 'queued', agent_name: null };
    const { container } = render(
      <Board
        board={{ cards: new Map([[queued.ticket_id, queued]]), lastEventId: 0 }}
        selectedSessionId={null}
        onSelect={() => undefined}
      />,
    );
    const agent = container.querySelector('.card-agent')!;
    expect(agent.textContent).toBe('Unassigned');
    expect(agent.getAttribute('title')).toBe('Not assigned yet');
    expect(agent.querySelector('svg.avatar-unassigned')).toBeTruthy();
  });

  it('is per ticket: the same ticket keeps its agent across sessions (retry, resume)', () => {
    // A started ticket from before UX-13a: no agent_name, so the hash name and face.
    const base = { ...BOARD_CARD_FIXTURE, column: 'implement', ticket_id: SEED_IDS.running.ticket };
    const first = cardHtml({ ...base, session_id: 'b2000000-0000-4000-8000-0000000000a1' });
    const second = cardHtml({ ...base, session_id: 'b2000000-0000-4000-8000-0000000000a2' });
    expect(first.name).toBe(agentName(SEED_IDS.running.ticket));
    expect(second).toEqual(first);
    const other = cardHtml({ ...base, ticket_id: SEED_IDS.askOlder.ticket });
    expect(other.name).toBe(agentName(SEED_IDS.askOlder.ticket));
    expect(other.traits).not.toEqual(first.traits);
    expect(agentName(SEED_IDS.askOlder.ticket)).not.toBe(agentName(SEED_IDS.running.ticket));
  });

  it('differs across ids', () => {
    expect(new Set(ids.map(agentName)).size).toBeGreaterThan(30);
    expect(new Set(ids.map((id) => JSON.stringify(avatarTraits(id)))).size).toBeGreaterThan(50);
    expect(new Set(ids.map((id) => avatarTraits(id).hair)).size).toBeGreaterThanOrEqual(6);
  });

  it('draws names from a curated list of 150+ unique first names', () => {
    expect(AGENT_NAMES.length).toBeGreaterThanOrEqual(150);
    expect(new Set(AGENT_NAMES).size).toBe(AGENT_NAMES.length);
  });

  it('renders the avatar as an svg at the requested size', () => {
    const { container } = render(<AgentAvatar seed={ids[0]!} size={20} />);
    const svg = container.querySelector('svg');
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute('width')).toBe('20');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(svg?.querySelectorAll('ellipse, circle, path').length).toBeGreaterThan(5);
  });

  it('gives each avatar on a page its own clipPath id', () => {
    const { container } = render(
      <>
        <AgentAvatar seed={ids[0]!} />
        <AgentAvatar seed={ids[0]!} />
        <AgentAvatar seed="Morgan" />
      </>,
    );
    const clipIds = [...container.querySelectorAll('clipPath')].map((c) => c.id);
    expect(clipIds).toHaveLength(3);
    expect(new Set(clipIds).size).toBe(3);
    container.querySelectorAll('svg').forEach((svg, i) => {
      expect(svg.querySelector('g[clip-path]')?.getAttribute('clip-path')).toBe(
        `url(#${clipIds[i]})`,
      );
    });
  });

  it('shows the avatar and name on every board card, queued ones included', async () => {
    render(<App api={createMockApi()} />);
    const title = await screen.findByText('Add pagination to /orders');
    const card = title.closest('article') as HTMLElement;
    expect(card.querySelector('svg.avatar')).toBeTruthy();
    expect(card.textContent).toContain(agentName(SEED_IDS.running.ticket));
    // UX-13b: no session yet, so nobody holds the ticket: Unassigned, with the neutral avatar.
    const queued = screen.getByText('Add /health').closest('article') as HTMLElement;
    expect(queued.querySelector('svg.avatar-unassigned')).toBeTruthy();
    expect(queued.textContent).toContain('Unassigned');
  });
});

describe('Details context', () => {
  const context = {
    plan: {
      summary: 'Add **cursor** pagination',
      steps: ['read routes', 'add cursor param', 'update tests'],
      meta: { files: 3, reviewed: false, owner: { team: 'web' } },
    },
    open_pr: { pr_url: 'https://github.com/x/y/pull/7' },
  };

  it('renders strings as markdown, arrays as lists, objects as nested lists; no raw JSON', () => {
    const { container } = render(<ContextView context={context} />);
    expect(container.querySelector('.ctx-state h4')?.textContent).toBe('plan');
    expect(container.querySelector('.ctx-row strong')).toBeNull(); // short string stays plain
    expect(container.querySelectorAll('.ctx-list li')).toHaveLength(3);
    expect(container.querySelectorAll('.ctx-dl .ctx-dl .ctx-dl')).toHaveLength(1); // meta.owner
    expect(screen.getByRole('link').getAttribute('href')).toBe('https://github.com/x/y/pull/7');
    // No JSON wall by default.
    expect(container.querySelector('pre')).toBeNull();
    expect(container.textContent).not.toMatch(/[{}"]/);

    fireEvent.click(screen.getByRole('button', { name: 'View raw JSON' }));
    expect(container.querySelector('pre.ctx-raw')?.textContent).toContain('"pr_url"');
  });

  it('renders multi-line strings as markdown and clamps long ones', () => {
    const long = Array.from({ length: 20 }, (_, i) => `- item **${i}**`).join('\n');
    const { container } = render(<ContextView context={{ s: { notes: long } }} />);
    expect(container.querySelector('.ctx-text.clamped')).toBeTruthy();
    expect(container.querySelectorAll('.ctx-text li')).toHaveLength(20);
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(container.querySelector('.ctx-text.clamped')).toBeNull();
  });

  it('renders a javascript: string as text, never a link', () => {
    const { container } = render(
      <ContextView
        context={{ s: { url: 'javascript:alert(1)', md: 'see [x](javascript:alert(1))\nmore' } }}
      />,
    );
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('javascript:alert(1)');
  });

  it('collapses subtrees deeper than 6 levels to compact JSON on demand', () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: { leaf: 1 } } } } } } } };
    const { container } = render(<ContextView context={{ s: deep }} />);
    // State block + 6 nested levels as definition lists, then the cap.
    expect(container.querySelectorAll('dl').length).toBe(6);
    expect(container.textContent).not.toContain('"leaf"');
    fireEvent.click(screen.getByRole('button', { name: /Show nested value \(1 keys\)/ }));
    expect(container.querySelector('.ctx-deep-json')?.textContent).toBe('{"g":{"leaf":1}}');
  });

  it('says so when there is no context', () => {
    render(<ContextView context={{}} />);
    expect(screen.getByText('No context yet.')).toBeTruthy();
  });

  it('lives in the Details tab of the panel', async () => {
    const { panel } = await setup('Bump node to 22 in CI');
    act(() => {
      fireEvent.click(panel.getByRole('tab', { name: 'Details' }));
    });
    fireEvent.click(await panel.findByRole('button', { name: /^Technical details/ }));
    const ctx = within(panel.getByRole('region', { name: 'Context' }));
    expect(ctx.getByRole('link').textContent).toBe(
      'https://github.com/benjgrad/fixture-app/pull/7',
    );
    expect(ctx.queryByText(/\{/)).toBeNull();
  });
});

describe('review requests in the panel (UX-4 FR-4)', () => {
  const PR = 'https://github.com/benjgrad/conductor/pull/42';
  /** The askNewer session's open request, as a review request (or not). */
  const asReview =
    (
      input: Partial<InputRequestDto>,
      moves?: SessionDetail['moves'],
      extra: Partial<SessionDetail> = {},
    ) =>
    (api: ReturnType<typeof createMockApi>) => {
      const get = api.getSession.bind(api);
      api.getSession = async (sid) => {
        const d = await get(sid);
        if (sid !== SEED_IDS.askNewer.session || !d.pending_input) return d;
        const pending = { ...d.pending_input, question: implementerReport(), ...input };
        return {
          ...d,
          card: { ...d.card, pr_url: PR, input_request: pending },
          pending_input: pending,
          ...(moves ? { moves } : {}),
          ...extra,
        };
      };
    };

  it('renders a Ready for review card: PR link, summary, full report collapsed', async () => {
    const { panel } = await setup(
      'Add audit log table',
      asReview({ origin_transition: 'personal_pr_ready_for_review' }),
    );
    const card = within(await panel.findByRole('region', { name: 'Ready for review' }));
    // UXR-35: green, a "Ready for review" chip, no "Action needed" caps.
    expect(card.getByText('Ready for review', { selector: '.request-chip' })).toBeTruthy();
    expect(card.queryByText(/Action needed/i)).toBeNull();
    expect(panel.getByRole('region', { name: 'Ready for review' }).className).toContain(
      'request-review',
    );
    expect(card.getByText(/Acceptance 8\/10/).textContent).toBe(
      'complete · Acceptance 8/10, gates ✓ · 1 for review',
    );
    expect(card.getByRole('link', { name: 'Open PR ↗' }).getAttribute('href')).toBe(PR);
    const toggle = card.getByRole('button', { name: 'Full report' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(card.queryByRole('region', { name: 'Full report' })).toBeNull();
    fireEvent.click(toggle);
    expect(card.getByRole('region', { name: 'Full report' })).toBeTruthy();
    expect(panel.queryByRole('region', { name: 'Pending input' })).toBeNull();
    // The composer still answers it, asking for changes (FR-3).
    const box = panel.getByLabelText<HTMLTextAreaElement>('Answer');
    expect(box.placeholder).toMatch(/^Ask .+ for changes…$/);
  });

  it("Full report shows the agent's own summary, not its hand-off line again (Poor handoff)", async () => {
    const summary =
      '- **Shell:** the top bar sits above the scroller.\n- Desktop is unchanged.\n\n' +
      '**Not verified:** needs a real iPhone after deploy.';
    const { panel } = await setup(
      'Add audit log table',
      asReview(
        { origin_transition: 'personal_pr_ready_for_review', question: 'Moved the top bar.' },
        undefined,
        { return_to: 'implementing', context: { implementing: { summary } } },
      ),
    );
    const card = within(await panel.findByRole('region', { name: 'Ready for review' }));
    fireEvent.click(card.getByRole('button', { name: 'Full report' }));
    const report = within(card.getByRole('region', { name: 'Full report' }));
    expect(report.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Shell: the top bar sits above the scroller.',
      'Desktop is unchanged.',
    ]);
    expect(report.getByText(/needs a real iPhone/)).toBeTruthy();
    expect(report.queryByText('Moved the top bar.')).toBeNull();
  });

  it('Full report falls back to the hand-off text without a summary', async () => {
    const { panel } = await setup(
      'Add audit log table',
      asReview(
        { origin_transition: 'personal_pr_ready_for_review', question: 'Moved the top bar.' },
        undefined,
        { return_to: 'implementing', context: {} },
      ),
    );
    const card = within(await panel.findByRole('region', { name: 'Ready for review' }));
    fireEvent.click(card.getByRole('button', { name: 'Full report' }));
    const report = within(card.getByRole('region', { name: 'Full report' }));
    expect(report.getByText('Moved the top bar.')).toBeTruthy();
  });

  it('Request changes… puts the cursor in the composer (FR-2)', async () => {
    const { panel } = await setup(
      'Add audit log table',
      asReview({ origin_transition: 'personal_pr_ready_for_review' }),
    );
    const card = within(await panel.findByRole('region', { name: 'Ready for review' }));
    fireEvent.click(card.getByRole('button', { name: 'Request changes…' }));
    expect(document.activeElement).toBe(panel.getByLabelText('Answer'));
  });

  it("Approve takes the review state's approving transition, offered once (FR-2)", async () => {
    const options = [
      { name: 'done', title: 'Merged, done', goto: 'done', needs_text: false },
      { name: 'request_changes', title: 'Request changes', goto: 'implement', needs_text: true },
    ];
    const transitions: [string, unknown][] = [];
    const { panel } = await setup('Add audit log table', (api) => {
      asReview({ origin_transition: 'personal_pr_ready_for_review' })(api);
      const get = api.getSession.bind(api);
      api.getSession = async (sid) => {
        const d = await get(sid);
        return sid === SEED_IDS.askNewer.session
          ? { ...d, card: { ...d.card, human_transitions: options } }
          : d;
      };
      api.transition = (sid, req) => {
        transitions.push([sid, req]);
        return Promise.resolve({ ok: true });
      };
    });
    const card = within(await panel.findByRole('region', { name: 'Ready for review' }));
    const approve = card.getByRole('button', { name: 'Approve' });
    expect(approve.classList.contains('primary')).toBe(true);
    // The generic buttons under the chat no longer repeat it.
    expect(panel.queryByRole('button', { name: /Merged, done/ })).toBeNull();
    expect(panel.getAllByRole('button', { name: /^Request changes/ })).toHaveLength(2);
    fireEvent.click(approve);
    await waitFor(() => expect(transitions).toHaveLength(1));
    expect(transitions[0]).toEqual([SEED_IDS.askNewer.session, { name: 'done' }]);
  });

  it('no Approve when the review state has no single approving transition', async () => {
    const { panel } = await setup(
      'Add audit log table',
      asReview({ origin_transition: 'personal_pr_ready_for_review' }),
    );
    const card = within(await panel.findByRole('region', { name: 'Ready for review' }));
    expect(card.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('a real question keeps the Pending input box', async () => {
    const { panel } = await setup(
      'Add audit log table',
      asReview({ question: 'Which DB?', origin_transition: 'scope_changed' }),
    );
    const box = within(await panel.findByRole('region', { name: 'Pending input' }));
    expect(box.getByText('Question')).toBeTruthy();
    expect(panel.queryByRole('region', { name: 'Ready for review' })).toBeNull();
    expect(panel.getByLabelText<HTMLTextAreaElement>('Answer').placeholder).toMatch(/^Answer .+…$/);
  });

  it('an older server (no origin_transition): the last move decides', async () => {
    const at = new Date().toISOString();
    const { panel } = await setup(
      'Add audit log table',
      asReview({}, [
        {
          at,
          from: 'implement',
          to: 'needs_input',
          transition: 'pr_ready_for_review',
          reason: null,
          actor: 'agent',
        },
      ]),
    );
    expect(await panel.findByRole('region', { name: 'Ready for review' })).toBeTruthy();
  });
});

describe('panel header while a permission is held (UXR-32 FR-2)', () => {
  it('the chip says "Waiting for permission", and the state again after the decision', async () => {
    let requestId = '';
    const { api } = await setup('Add pagination to /orders', (a) => {
      requestId = a.requestPermission(SEED_IDS.running.session, 'Bash', { command: 'ls' });
    });
    const chip = () => document.querySelector('.detail-head .chip.status');
    expect(chip()?.textContent).toBe('Waiting for permission');
    expect(chip()?.className).toContain('status-needs_permission');
    await api.decidePermission(requestId, { behavior: 'allow', scope: 'once' });
    await waitFor(() => expect(chip()?.textContent).not.toBe('Waiting for permission'));
    expect(chip()?.className).toContain('status-running');
  });
});
