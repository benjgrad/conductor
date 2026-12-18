// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockApi, type MockApi } from '../api/mock.js';
import { App } from '../App.js';
import { CONNECT_CLAUDE_URL } from '../help/HelpPage.js';
import { SIGHUP_COMMAND } from './content.js';
import { newVisitForTests } from './dismissal.js';
import { SetupGuide } from './SetupGuide.js';
import { POLL_MS, TROUBLESHOOT_AFTER_MS } from './steps.js';
import { ToastProvider } from '../components/Toast.js';

// UX-8: the guided first-machine setup.

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

const FIRST = { name: 'Set up your first machine' } as const;
/** The whole <App> takes well over the 1 s default to show under a full parallel run. */
const APP_LOAD = { timeout: 10_000 } as const;

/**
 * A full `<App>` render loads the whole board, and its first render in a file can take longer
 * than Testing Library's 1 s `findBy*` default on a busy machine (seen at ~1.8 s under load).
 */
const APP_WAIT = { timeout: 4_000 } as const; // under vitest's 5 s test timeout

function renderGuide(api: MockApi = createMockApi({ machines: 'none' })) {
  const handlers = { onDismiss: vi.fn(), onCreateTicket: vi.fn(), onFinish: vi.fn() };
  render(
    <ToastProvider>
      <SetupGuide api={api} first {...handlers} />
    </ToastProvider>,
  );
  return { api, ...handlers };
}

const goToStep = (name: string | RegExp) =>
  fireEvent.click(
    within(screen.getByRole('navigation', { name: 'Setup steps' })).getByRole('button', { name }),
  );

describe('first-run guide (FR-1)', () => {
  it('shows on the board when the account has no machines; dismissed → hidden this visit', async () => {
    render(<App api={createMockApi({ machines: 'none' })} />);
    expect(await screen.findByRole('region', FIRST, APP_LOAD)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Queued' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New ticket' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: "I'll do this later" }));
    expect(screen.queryByRole('region', FIRST)).toBeNull();
    expect(screen.getByRole('region', { name: 'Queued' })).toBeTruthy();

    // Same visit (e.g. the app remounts): still hidden.
    cleanup();
    render(<App api={createMockApi({ machines: 'none' })} />);
    expect(await screen.findByRole('region', { name: 'Queued' }, APP_LOAD)).toBeTruthy();
    await act(async () => {});
    expect(screen.queryByRole('region', FIRST)).toBeNull();
  });

  it('reappears on the next visit while the account still has no machines', async () => {
    render(<App api={createMockApi({ machines: 'none' })} />);
    fireEvent.click(await screen.findByRole('button', { name: "I'll do this later" }, APP_LOAD));
    cleanup();

    newVisitForTests();
    render(<App api={createMockApi({ machines: 'none' })} />);
    expect(await screen.findByRole('region', FIRST, APP_LOAD)).toBeTruthy();
  });

  it('a throwing localStorage still shows it, and dismissing still hides it', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    render(<App api={createMockApi({ machines: 'none' })} />);
    fireEvent.click(await screen.findByRole('button', { name: "I'll do this later" }, APP_LOAD));
    expect(screen.queryByRole('region', FIRST)).toBeNull();
  });

  it('is not shown when the account has a machine', async () => {
    render(<App api={createMockApi()} />);
    expect(await screen.findByText('Add pagination to /orders', undefined, APP_WAIT)).toBeTruthy();
    await act(async () => {});
    expect(screen.queryByRole('region', FIRST)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Add a machine' })).toBeNull();
  });

  it('the Machines page "Guided setup" link opens it, also with machines (UXR-27)', async () => {
    window.history.replaceState(null, '', '/#/machines');
    render(<App api={createMockApi()} />);
    const page = within(await screen.findByRole('region', { name: 'Machines' }, APP_WAIT));
    // Add a machine is not in the top bar.
    const bar = within(document.querySelector<HTMLElement>('header.topbar')!);
    expect(bar.queryByRole('link', { name: 'Add a machine' })).toBeNull();
    fireEvent.click(page.getByRole('link', { name: 'Guided setup' }));
    expect(await screen.findByRole('region', { name: 'Add a machine' })).toBeTruthy();
    // The guided setup is part of Machines: that tab, and only it, is current.
    expect(bar.getByRole('link', { name: 'Machines' }).getAttribute('aria-current')).toBe('page');
    expect(bar.getByRole('link', { name: 'Board' }).getAttribute('aria-current')).toBeNull();

    // "I'll do this later" from #/setup goes back to the board.
    fireEvent.click(screen.getByRole('button', { name: "I'll do this later" }));
    await waitFor(() => expect(window.location.hash).toBe('#/'));
    expect(screen.getByRole('region', { name: 'Queued' })).toBeTruthy();
  });

  it('the Machines page links to the guided setup and Connect Claude', async () => {
    window.history.replaceState(null, '', '/#/machines');
    render(<App api={createMockApi({ machines: 'none' })} />);
    const page = within(await screen.findByRole('region', { name: 'Machines' }, APP_WAIT));
    expect(page.getByRole('link', { name: 'Guided setup' }).getAttribute('href')).toBe('#/setup');
    expect(
      (await page.findByRole('link', { name: 'follow the guided setup' })).getAttribute('href'),
    ).toBe('#/setup');
    expect(page.getByRole('link', { name: 'Connect Claude' }).getAttribute('href')).toBe(
      CONNECT_CLAUDE_URL,
    );
    expect(page.queryByRole('link', { name: 'Help: add a machine' })).toBeNull();
  });
});

describe('step 1, prerequisites (FR-2)', () => {
  it.each([
    [
      'macOS',
      ['brew install node', '. ~/.nvm/nvm.sh', 'brew install gh', 'xcode-select --install'],
    ],
    ['Linux', ['. ~/.nvm/nvm.sh', 'nvm install 22', 'sudo apt install git']],
  ])('the %s tab shows install and check commands, each with a copy button', (tab, installs) => {
    renderGuide();
    fireEvent.click(screen.getByRole('tab', { name: tab }));
    expect(screen.getByRole('tab', { name: tab }).getAttribute('aria-selected')).toBe('true');
    const panel = within(screen.getByRole('tabpanel'));
    for (const command of [
      ...installs,
      'node -v',
      'git --version',
      'claude --version',
      'gh --version',
      'gh auth status',
      'gh auth login',
    ]) {
      const input = panel.getByDisplayValue(command);
      const label = input.getAttribute('aria-label')!;
      expect(panel.getByRole('button', { name: `Copy ${label}` })).toBeTruthy();
    }
    expect(panel.getByText(/needed|pull requests/i)).toBeTruthy();
  });

  it('arrow keys move between the OS tabs', () => {
    renderGuide();
    fireEvent.click(screen.getByRole('tab', { name: 'macOS' }));
    fireEvent.keyDown(screen.getByRole('tab', { name: 'macOS' }), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Linux' }).getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Linux' }));
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Linux' }), { key: 'ArrowLeft' });
    expect(screen.getByRole('tab', { name: 'macOS' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(screen.getByRole('tab', { name: 'macOS' }), { key: 'ArrowLeft' });
    expect(screen.getByRole('tab', { name: 'Windows' }).getAttribute('aria-selected')).toBe('true');
  });

  it('the Windows tab shows PowerShell commands and the native Claude Code (MW-T11)', () => {
    renderGuide();
    fireEvent.click(screen.getByRole('tab', { name: 'Windows' }));
    const panel = within(screen.getByRole('tabpanel'));
    expect(panel.getByText('Run every command in PowerShell.')).toBeTruthy();
    for (const command of [
      'winget install OpenJS.NodeJS.LTS',
      'winget install --id Git.Git -e',
      'irm https://claude.ai/install.ps1 | iex',
      'winget install --id GitHub.cli -e',
      'gh auth login',
      'node -v',
      'claude --version',
    ]) {
      expect(panel.getByDisplayValue(command)).toBeTruthy();
    }
    // U-110: npm's claude.cmd doesn't work on Windows.
    expect(panel.queryByDisplayValue('npm install -g @anthropic-ai/claude-code')).toBeNull();
    expect(panel.queryByDisplayValue(/nvm|brew|apt/)).toBeNull();
  });
});

describe('step 2, install and enroll (FR-3)', () => {
  it('Windows, picked in step 1, gets the PowerShell command and start line (MW-T11)', async () => {
    renderGuide();
    fireEvent.click(screen.getByRole('tab', { name: 'Windows' }));
    goToStep(/Install and enroll/);
    expect(screen.getByRole('tab', { name: 'Windows' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Generate install command' }));
    const input = await screen.findByLabelText<HTMLInputElement>('Install command');
    expect(input.value).toBe(
      "$env:CONDUCTOR_ENROLL_TOKEN='mock-enroll-1'; irm http://localhost/install.ps1 | iex",
    );
    expect(screen.getByText(/No\s+administrator rights/)).toBeTruthy();
    expect(screen.queryByText(/No sudo/)).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('Start the daemon').value).toBe(
      'conductor-daemon',
    );

    // The same token, the other OS: no new command needed.
    fireEvent.click(screen.getByRole('tab', { name: 'Linux' }));
    expect(screen.getByLabelText<HTMLInputElement>('Install command').value).toBe(
      'curl -fsSL http://localhost/install.sh | sh -s -- --token mock-enroll-1',
    );
  });

  it('says so when the server sends no Windows command', async () => {
    const api = createMockApi({ machines: 'none' });
    const create = api.createEnrollmentToken.bind(api);
    vi.spyOn(api, 'createEnrollmentToken').mockImplementation(async () => {
      const created = await create();
      delete created.command_windows;
      return created;
    });
    renderGuide(api);
    goToStep(/Install and enroll/);
    fireEvent.click(screen.getByRole('tab', { name: 'Windows' }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate install command' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/no Windows installer/);
    expect(screen.queryByLabelText('Install command')).toBeNull();
  });

  it('shows the command once with a countdown; a remount drops it', async () => {
    renderGuide();
    goToStep(/Install and enroll/);
    fireEvent.click(screen.getByRole('button', { name: 'Generate install command' }));
    const input = await screen.findByLabelText<HTMLInputElement>('Install command');
    const command = input.value;
    expect(command).toMatch(/--token mock-enroll-1$/);
    expect(screen.getByLabelText('Time left').textContent).toMatch(/^(30:00|29:5\d)$/);
    expect(screen.getByRole('button', { name: 'Copy Install command' })).toBeTruthy();
    expect(screen.getByText(/automatically at login is coming soon/)).toBeTruthy();
    expect(screen.queryByLabelText('Install command (start at login)')).toBeNull();
    expect(screen.getByText(/No sudo/)).toBeTruthy();
    expect(screen.getByDisplayValue('~/.conductor/bin/conductor-daemon')).toBeTruthy();

    // Never stored anywhere the browser keeps.
    const stored = Object.keys(localStorage).map((k) => `${k}=${localStorage.getItem(k)}`);
    expect(stored.join('\n')).not.toContain('mock-enroll');
    expect(window.location.href).not.toContain('mock-enroll');

    cleanup();
    renderGuide();
    goToStep(/Install and enroll/);
    expect(screen.queryByDisplayValue(command)).toBeNull();
    expect(screen.getByRole('button', { name: 'Generate install command' })).toBeTruthy();
  });
});

describe('step 3, wait for the machine (FR-4)', () => {
  it('turns green with the new machine once it is online', async () => {
    vi.useFakeTimers();
    const { api } = renderGuide();
    await act(async () => {}); // the baseline machine list
    goToStep('Connect');
    expect(screen.getByText(/Waiting for your machine to connect/)).toBeTruthy();

    api.connectMachine({ name: 'my-laptop', os: 'linux', arch: 'x64', daemon_version: '0.4.0' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    const ok = screen.getByText(/my-laptop is online/).closest('[role="status"]') as HTMLElement;
    expect(ok.textContent).toContain('linux/x64');
    expect(ok.textContent).toContain('daemon 0.4.0');
    expect(ok.textContent).toContain('Claude Code 2.1.0');
    expect(screen.queryByText(/Waiting for your machine/)).toBeNull();
  });

  it('a machine that already existed does not count as the new one', async () => {
    vi.useFakeTimers();
    const api = createMockApi();
    renderGuide(api);
    await act(async () => {});
    goToStep('Connect');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(screen.getByText(/Waiting for your machine to connect/)).toBeTruthy();
  });

  it('a machine enrolled but offline when the guide opened turns it green when it connects', async () => {
    vi.useFakeTimers();
    const api = createMockApi({ machines: 'none' });
    const id = api.connectMachine({ name: 'enrolled-box', status: 'offline' });
    renderGuide(api);
    await act(async () => {});
    goToStep('Connect');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(screen.getByText(/Waiting for your machine to connect/)).toBeTruthy();

    api.updateMachine(id, { status: 'online' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(screen.getByText(/enrolled-box is online/)).toBeTruthy();
  });

  it('…also after the guide remounts while that machine is still offline', async () => {
    vi.useFakeTimers();
    const api = createMockApi({ machines: 'none' });
    const id = api.connectMachine({ name: 'enrolled-box', status: 'offline' });
    renderGuide(api);
    await act(async () => {});
    goToStep('Connect');
    cleanup();

    renderGuide(api);
    await act(async () => {}); // a new baseline, the machine still offline
    goToStep('Connect');
    api.updateMachine(id, { status: 'online' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    expect(screen.getByText(/enrolled-box is online/)).toBeTruthy();
  });

  it('shows troubleshooting after 2 minutes without a machine', async () => {
    vi.useFakeTimers();
    renderGuide();
    await act(async () => {});
    goToStep('Connect');
    expect(screen.queryByRole('heading', { name: 'Troubleshooting' })).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TROUBLESHOOT_AFTER_MS);
    });
    const help = within(
      screen.getByRole('heading', { name: 'Troubleshooting' }).closest('section')!,
    );
    expect(help.getByText(/Is the daemon running/)).toBeTruthy();
    expect(help.getByText(/Is Claude Code on the PATH/)).toBeTruthy();
    expect(help.queryByText(/Node\.js/)).toBeNull();
    expect(help.getByText(/proxy or firewall/)).toBeTruthy();
    expect(help.getByText(/daemon's output/)).toBeTruthy();

    // An expired token → back to step 2 for a new command.
    fireEvent.click(help.getByRole('button', { name: 'Generate a new command' }));
    expect(screen.getByRole('button', { name: 'Generate install command' })).toBeTruthy();
  });
});

describe('step 4, repos and capabilities (FR-5)', () => {
  async function connectAndOpenStep4(
    api: MockApi,
    patch: Parameters<MockApi['connectMachine']>[0],
  ) {
    vi.useFakeTimers();
    renderGuide(api);
    await act(async () => {});
    goToStep('Connect');
    api.connectMachine(patch);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    goToStep(/Repos and checks/);
  }

  it('on Windows: PowerShell roots and restart, no hang-up signal (MW-T11)', async () => {
    const api = createMockApi({ machines: 'none' });
    vi.useFakeTimers();
    renderGuide(api);
    await act(async () => {});
    fireEvent.click(screen.getByRole('tab', { name: 'Windows' }));
    goToStep('Connect');
    api.connectMachine({ name: 'work-laptop', os: 'win32', arch: 'x64' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    goToStep(/Repos and checks/);
    expect(screen.getByLabelText<HTMLInputElement>('Set the repo roots').value).toBe(
      'conductor-daemon config roots $HOME/code',
    );
    expect(screen.getByLabelText<HTMLInputElement>('Start the daemon again').value).toBe(
      'conductor-daemon',
    );
    expect(screen.queryByLabelText('Rescan now')).toBeNull();
    expect(screen.queryByText(/hang-up signal/)).toBeNull();
  });

  const caps = (cli: { name: string; version: string | null; authed: boolean | null }[]) => ({
    cli: cli.map((c) => ({ ...c, repo: null })),
    mcp: [],
    skill: [],
    agent: [],
    claude: [{ name: 'claude', version: '2.1.0', authed: null, repo: null }],
    codex: [],
  });

  it('lists the reported repos and checks; gh not signed in → a warning with the fix', async () => {
    const api = createMockApi({ machines: 'none' });
    await connectAndOpenStep4(api, {
      repos: [
        {
          remote: 'github.com/org/app',
          path: '/home/me/code/app',
          mode: 'reference',
          default_branch: 'main',
        },
      ],
      capabilities: caps([{ name: 'gh', version: '2.62.0', authed: false }]),
    });
    expect(
      screen.getByDisplayValue('~/.conductor/bin/conductor-daemon config roots ~/code'),
    ).toBeTruthy();
    // UX-8b FR-1: restart first, then the signal that reaches only the daemon.
    expect(screen.getByText(/press Ctrl-C in\s+its terminal/)).toBeTruthy();
    const restart = screen.getByLabelText<HTMLInputElement>('Start the daemon again');
    expect(restart.value).toBe('~/.conductor/bin/conductor-daemon');
    const signal = screen.getByDisplayValue(SIGHUP_COMMAND);
    expect(restart.compareDocumentPosition(signal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const repos = within(screen.getByRole('region', { name: 'Reported repos' }));
    expect(repos.getByText('1 repo')).toBeTruthy();
    expect(repos.getByText('org/app')).toBeTruthy();
    const checks = within(screen.getByRole('list', { name: 'Checks' }));
    expect(checks.getByText(/✓ Claude Code 2.1.0/)).toBeTruthy();
    expect(checks.getByText(/gh isn't signed in/)).toBeTruthy();
    expect(checks.getByDisplayValue('gh auth login')).toBeTruthy();
  });

  it('updates live from the inventory; gh signed in → ✓', async () => {
    const api = createMockApi({ machines: 'none' });
    await connectAndOpenStep4(api, {
      repos: [],
      capabilities: caps([{ name: 'gh', version: '2.62.0', authed: false }]),
    });
    expect(screen.getByText(/No repos found yet/)).toBeTruthy();
    const id = (await api.listMachines())[0]!.id;
    api.updateMachine(id, {
      repos: [
        { remote: 'github.com/org/app', path: '/a', mode: 'reference', default_branch: null },
      ],
      capabilities: caps([{ name: 'gh', version: '2.62.0', authed: true }]),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByText('org/app')).toBeTruthy();
    expect(screen.getByText(/✓ gh 2.62.0, signed in/)).toBeTruthy();
  });

  it('gh missing → install fix; gh too old → upgrade warning', async () => {
    let api = createMockApi({ machines: 'none' });
    await connectAndOpenStep4(api, { os: 'darwin', capabilities: caps([]) });
    expect(screen.getByText(/GitHub CLI \(gh\) isn't installed/)).toBeTruthy();
    expect(screen.getByDisplayValue('brew install gh')).toBeTruthy();
    cleanup();

    api = createMockApi({ machines: 'none' });
    await connectAndOpenStep4(api, {
      capabilities: caps([{ name: 'gh', version: '2.30.0', authed: true }]),
    });
    expect(
      screen.getByText(/gh 2.30.0 is too old for pull requests \(needs ≥ 2.40.0\)/),
    ).toBeTruthy();
  });

  it('without a connected machine it points back to step 3', () => {
    renderGuide();
    goToStep(/Repos and checks/);
    fireEvent.click(screen.getByRole('button', { name: 'Go to Connect' }));
    expect(screen.getByText(/Waiting for your machine to connect/)).toBeTruthy();
  });
});

describe('step 5, done (FR-6)', () => {
  it('links to Machines; "Create your first ticket" opens the ticket editor', async () => {
    render(<App api={createMockApi({ machines: 'none' })} />);
    await screen.findByRole('region', FIRST, APP_WAIT);
    goToStep('Done');
    expect(screen.getByText('Your machine is ready.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Machines' }).getAttribute('href')).toBe(
      '#/machines',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create your first ticket' }));
    expect(screen.queryByRole('region', FIRST)).toBeNull();
    expect(screen.getByRole('dialog', { name: 'New ticket' })).toBeTruthy();
  });
});

describe('accessibility (NFR-3)', () => {
  it('marks and announces the current step, and focuses its heading', () => {
    renderGuide();
    const steps = within(screen.getByRole('navigation', { name: 'Setup steps' }));
    expect(
      steps.getByRole('button', { name: /Check the prerequisites/ }).getAttribute('aria-current'),
    ).toBe('step');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(
      steps.getByRole('button', { name: /Install and enroll/ }).getAttribute('aria-current'),
    ).toBe('step');
    expect(
      steps.getByRole('button', { name: /Check the prerequisites/ }).getAttribute('aria-current'),
    ).toBeNull();
    expect(screen.getByText('Step 2 of 5: Install and enroll').getAttribute('aria-live')).toBe(
      'polite',
    );
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: '2. Install and enroll' }),
    );
  });

  it('confirms a copy in the shared toast (UXR-55)', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderGuide();
    fireEvent.click(screen.getByRole('tab', { name: 'macOS' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy Check git' }));
    const toast = screen.getByRole('status', { name: 'Notifications' });
    expect(toast.getAttribute('aria-live')).toBe('polite');
    await waitFor(() => expect(toast.textContent).toBe('Copied'));
    expect(writeText).toHaveBeenCalledWith('git --version');
  });
});
