import type { MeResponse, TicketSearchResult } from '@conductor/shared';
import {
  Archive,
  CalendarClock,
  ChartColumn,
  CircleHelp,
  LayoutDashboard,
  ListChecks,
  Plus,
  Server,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApiClient } from './api/client.js';
import { AdminPage } from './admin/Admin.js';
import { AccountMenu } from './auth/AccountMenu.js';
import { NETWORK } from './auth/errors.js';
import { Reset } from './auth/Reset.js';
import { isUnauthorized, withAuthRedirect } from './auth/session.js';
import { SignIn } from './auth/SignIn.js';
import { SignUp } from './auth/SignUp.js';
import { useBoard } from './board/hooks.js';
import { ArchivePage } from './components/ArchivePage.js';
import { Board } from './components/Board.js';
import { CreateTicketForm } from './components/CreateTicketForm.js';
import { DetailPanel } from './components/DetailPanel.js';
import { TicketList } from './components/TicketList.js';
import { TicketPanel } from './components/TicketPanel.js';
import { readFocus, writeFocus } from './components/board-layout.js';
import { TicketSearch } from './components/TicketSearch.js';
import { ToastProvider } from './components/Toast.js';
import { NavIcon } from './components/NavIcon.js';
import {
  useDocumentClass,
  useElementHeightVar,
  useIsMobile,
  useIsWide,
  useVisualViewportHeight,
} from './components/useMediaQuery.js';
import { HelpLink, HelpPage, isHelpPath } from './help/HelpPage.js';
import { SETUP_GUIDE_URL } from './machines/format.js';
import { MachinesPage } from './machines/Machines.js';
import {
  currentPath,
  goTo,
  parseHash,
  routeHash,
  signInPath,
  type Route,
  useHashRoute,
  usePath,
} from './nav.js';
import { useOpenFromNotification } from './notify/open-ticket.js';
import { useNeedsInputNotifications } from './notify/useNeedsInputNotifications.js';
import { useTransitionNotifications } from './notify/useTransitionNotifications.js';
import { dismiss, isDismissed } from './onboarding/dismissal.js';
import { SetupGuide } from './onboarding/SetupGuide.js';
import { Tour } from './onboarding/Tour.js';
import { clearTourPending, isTourPending, markTourPending } from './onboarding/tour-storage.js';
import { LANDING_PATH, Landing } from './landing/Landing.js';
import { InsightsPage } from './insights/InsightsPage.js';
import { RepoChecksPage } from './repo-checks/RepoChecksPage.js';
import { SchedulesPage } from './schedules/SchedulesPage.js';
import { DiscardDraftConfirm, useDraftGuard } from './workflow/draft-guard.js';
import { WorkflowsView } from './workflow/WorkflowsView.js';

export interface AppProps {
  api: ApiClient;
  /** UX-11: icon-only top bar. Defaults to on below the phone breakpoint (11-web-ui). */
  compact?: boolean | undefined;
}

/**
 * M2-T05: the sign-in gate. `/signin`, `/signup` and `/reset` render on their own. Anything else
 * renders the app and asks GET /api/me at once (in `local` mode that is the local user, so dev is
 * unchanged); the account menu waits for the answer. The app's ApiClient sends any 401, REST or
 * SSE, to `/signin?next=<where they were>` (auth/session.ts), as does a 401 from /api/me.
 */
export function App(props: AppProps) {
  // UXR-55: the toast region wraps every page (shell, setup, admin, help, sign-in).
  return (
    <ToastProvider>
      <AppRoutes {...props} />
    </ToastProvider>
  );
}

function AppRoutes({ api, compact: compactProp }: AppProps) {
  const { pathname, search } = usePath();
  const mobile = useIsMobile();
  useVisualViewportHeight(mobile);
  const compact = compactProp ?? mobile;
  const [me, setMe] = useState<MeResponse | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeNonce, setProbeNonce] = useState(0);

  const onUnauthorized = useCallback(() => {
    setMe(null);
    if (window.location.pathname !== '/signin') {
      goTo(signInPath(currentPath()), { replace: true });
    }
  }, []);
  const guarded = useMemo(() => withAuthRedirect(api, onUnauthorized), [api, onUnauthorized]);

  const authPage = pathname === '/signin' || pathname === '/signup' || pathname === '/reset';
  // Support Signup: the public landing page, signed out and API-free like the help pages.
  const landingPage = pathname === LANDING_PATH;
  const adminAlias = pathname === '/admin';
  // UX-8: the help pages need no account and no API; `#/help/…` is the first one's alias.
  const helpPage = isHelpPath(pathname);
  const helpAlias = pathname === '/' && parseHash(window.location.hash).view === 'help';

  useEffect(() => {
    if (adminAlias) goTo('/#/admin', { replace: true });
    else if (helpAlias) goTo(SETUP_GUIDE_URL, { replace: true });
  }, [adminAlias, helpAlias]);

  const needsProbe =
    !authPage && !landingPage && !adminAlias && !helpPage && !helpAlias && me === null;
  useEffect(() => {
    if (!needsProbe) return;
    let cancelled = false;
    api.me().then(
      (res) => {
        if (!cancelled) setMe(res);
      },
      (err: unknown) => {
        if (cancelled) return;
        if (!isUnauthorized(err)) {
          setProbeError(NETWORK);
          return;
        }
        // A signed-out visit to the front door gets the landing page; any deeper link (a card,
        // a view) still goes to sign-in and comes back to it.
        if (currentPath() === '/') goTo(LANDING_PATH, { replace: true });
        else onUnauthorized();
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, needsProbe, onUnauthorized, probeNonce]);

  const params = new URLSearchParams(search);
  if (pathname === '/signin') {
    return <SignIn api={api} next={params.get('next')} onSignedIn={setMe} />;
  }
  if (pathname === '/signup') {
    return (
      <SignUp
        api={api}
        invite={params.get('invite')}
        onSignedIn={(signedUp) => {
          // The onboarding tour opens once on the new account's first board.
          markTourPending(signedUp.user.id);
          setMe(signedUp);
        }}
      />
    );
  }
  if (landingPage) return <Landing />;
  if (pathname === '/reset') return <Reset api={api} token={params.get('token')} />;
  if (helpPage) return <HelpPage path={pathname} />;
  if (adminAlias || helpAlias) return null;
  if (probeError !== null) {
    return (
      <div className="app-gate">
        <p role="alert" className="error">
          {probeError}
        </p>
        <button
          type="button"
          onClick={() => {
            setProbeError(null);
            setProbeNonce((n) => n + 1);
          }}
        >
          Retry
        </button>
      </div>
    );
  }
  return (
    <Shell
      api={guarded}
      me={me}
      compact={compact}
      mobile={mobile}
      onSignedOut={() => {
        setMe(null);
        goTo('/signin', { replace: true });
      }}
    />
  );
}

/** A top-bar page; `currentNav` names the one that is the current page. */
export type NavPage =
  'board' | 'workflows' | 'machines' | 'repo-checks' | 'insights' | 'schedules' | 'archive';

/**
 * UXR-27 FR-5: which top-bar link carries `aria-current="page"` (at most one). The guided setup
 * (`#/setup`) is part of Machines; the first-run guide shows on the board, so Board. Admin is in
 * the account menu (its item is marked instead) and the help pages have no bar.
 */
export function currentNav(route: Route): NavPage | null {
  switch (route.view) {
    case 'board':
      return 'board';
    case 'setup':
    case 'machines':
      return 'machines';
    case 'workflows':
      return 'workflows';
    case 'repo-checks':
      return 'repo-checks';
    case 'insights':
      return 'insights';
    case 'schedules':
      return 'schedules';
    case 'archive':
      return 'archive';
    case 'admin':
    case 'help':
      return null;
  }
}

interface ShellProps {
  api: ApiClient;
  /** null until GET /api/me answers. */
  me: MeResponse | null;
  onSignedOut: () => void;
  compact: boolean;
  /** 11-web-ui: the phone layout (one board column, full-screen panel and form). */
  mobile: boolean;
}

/** The favicon's mark (index.html), the bar's title on a phone. */
function LogoMark() {
  return (
    <svg className="logo-mark" viewBox="0 0 64 64" width="28" height="28" aria-hidden="true">
      <rect x="4" y="4" width="56" height="56" rx="14" fill="#3b4cca" />
      <path d="M18 22h28M18 32h20M18 42h24" stroke="#fff" strokeWidth="5" strokeLinecap="round" />
    </svg>
  );
}

function Shell({ api, me, onSignedOut, compact, mobile }: ShellProps) {
  const { board, error, loadMore, loading } = useBoard(api);
  const [selected, setSelectedSession] = useState<string | null>(null);
  // A card with no session (Queued) opens by its ticket; at most one of the two is set.
  const [selectedTicket, setSelectedTicket] = useState<string | null>(null);
  const setSelected = useCallback((sessionId: string | null) => {
    setSelectedSession(sessionId);
    setSelectedTicket(null);
  }, []);
  const selectTicket = useCallback((ticketId: string) => {
    setSelectedSession(null);
    setSelectedTicket(ticketId);
  }, []);
  const [creating, setCreating] = useState(false);
  // UXR-37 (11-web-ui §Desktop detail layout): on desktop the panel beside the board is narrower,
  // its request comes first, and the focus toggle swaps the board for a ticket list. The choice
  // is remembered.
  const wide = useIsWide() && !mobile;
  const [focus, setFocusState] = useState(readFocus);
  const setFocus = useCallback((on: boolean) => {
    setFocusState(on);
    writeFocus(on);
  }, []);
  const toggleFocus = useCallback(() => setFocus(!focus), [focus, setFocus]);
  const topbarRef = useRef<HTMLElement>(null);
  useElementHeightVar(topbarRef, '--topbar-h');
  // 11-web-ui §Breakpoint: on a phone the document never scrolls; `.app-body` does, under the bar.
  useDocumentClass('app-shell', mobile);
  const draft = useDraftGuard();
  const [route, navigate] = useHashRoute(draft.guard, draft.onBlocked);
  // UX-14: title count, favicon dot and a browser notification per new question.
  const openSession = (sessionId: string) => {
    navigate({ view: 'board' });
    setSelected(sessionId);
  };
  // UXR-84: an example ticket on the Insights page opens on the board.
  const openTicket = (ticketId: string) => {
    const card = board.cards.get(ticketId);
    navigate({ view: 'board' });
    if (card?.session_id) setSelected(card.session_id);
    else if (card) selectTicket(ticketId);
    // Not on the board: an old Done ticket outside the loaded pages. Its latest session opens it.
    else openUnloaded(ticketId);
  };
  const openUnloaded = (ticketId: string) => {
    api.getTicket(ticketId).then(
      (t) => (t.session_id !== null ? setSelected(t.session_id) : selectTicket(ticketId)),
      // Gone or not the account's: nothing to open (as before paging).
      () => undefined,
    );
  };
  const ticketTitle = (ticketId: string) => board.cards.get(ticketId)?.title ?? null;
  // UXR-85: a search result or an Archive row opens its panel over the board (or the Archive).
  const openResult = (t: TicketSearchResult) => {
    if (route.view !== 'board' && route.view !== 'archive') {
      navigate({ view: 'board' });
      // The draft guard held the user back: stay, open nothing.
      if (parseHash(window.location.hash).view !== 'board') return;
    }
    if (t.session_id !== null) setSelected(t.session_id);
    else selectTicket(t.id);
  };
  useNeedsInputNotifications(board, openSession);
  useTransitionNotifications(board, openSession);
  // UX-16: a push notification's tap opens its ticket (#/?ticket=…).
  // UXR-83: a queued ticket (a schedule's fresh run) has no session yet: open it by its ticket.
  useOpenFromNotification(
    board,
    openSession,
    (ticketId) => {
      navigate({ view: 'board' });
      selectTicket(ticketId);
    },
    (ticketId) => {
      navigate({ view: 'board' });
      openUnloaded(ticketId);
    },
  );
  // UX-8 FR-1: the account's machine count, asked once per load. With none (and the guide not
  // dismissed this visit), the board area shows the setup guide. Not re-polled, so the guide stays
  // while the new machine connects in its step 3.
  const [machineCount, setMachineCount] = useState<number | null>(null);
  const [firstRun, setFirstRun] = useState(false);
  const userId = me?.user.id ?? null;
  // Support Signup: the onboarding tour, once after sign-up and from the account menu.
  const [tour, setTour] = useState(() => userId !== null && isTourPending(userId));
  // The user is known only once /api/me answers: check then (adjusted while rendering).
  const [tourUser, setTourUser] = useState(userId);
  if (tourUser !== userId) {
    setTourUser(userId);
    if (userId !== null && isTourPending(userId)) setTour(true);
  }
  const closeTour = useCallback(() => {
    if (userId !== null) clearTourPending(userId);
    setTour(false);
  }, [userId]);

  useEffect(() => {
    if (userId === null) return;
    let cancelled = false;
    api.listMachines().then(
      (rows) => {
        if (cancelled) return;
        const count = rows.filter((r) => r.revoked_at === null).length;
        setMachineCount(count);
        setFirstRun(count === 0 && !isDismissed(userId));
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [api, userId]);

  useEffect(() => {
    if (route.view === 'help') goTo(SETUP_GUIDE_URL, { replace: true });
  }, [route.view]);

  // A form left open on the board doesn't come back with the next visit (adjusted while rendering).
  const [lastView, setLastView] = useState(route.view);
  if (lastView !== route.view) {
    setLastView(route.view);
    if (route.view !== 'board') setCreating(false);
  }

  const guide = route.view === 'setup' || (route.view === 'board' && firstRun);

  function hideGuide() {
    setFirstRun(false);
    if (route.view === 'setup') navigate({ view: 'board' });
  }

  // UX-11: in compact mode only the icon shows, so the control is named by its label instead.
  const iconOnly = (label: string) => (compact ? { 'aria-label': label, title: label } : {});
  const labelled = (icon: LucideIcon, label: string) => (
    <>
      <NavIcon icon={icon} />
      <span className="nav-label">{label}</span>
    </>
  );

  const showForm = route.view === 'board' && !guide && creating;
  // UXR-41: the page under the desktop New ticket sheet doesn't scroll (the phone locks `.app`).
  useDocumentClass('modal-open', showForm && !mobile);
  // UXR-26: on the desktop board the document never scrolls; the shell is the window's height.
  const boardView = route.view === 'board' && !guide;
  const current = currentNav(route);
  const page = (p: NavPage) => (current === p ? ('page' as const) : undefined);
  // On a phone the page tabs scroll sideways (styles.css): keep the current one in view.
  useEffect(() => {
    if (!mobile || current === null) return;
    topbarRef.current
      ?.querySelector<HTMLElement>('nav[aria-label="Main"] [aria-current="page"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [mobile, current]);

  // UXR-27 FR-4: New ticket works from every page. Off the board (or over the guide) it goes to the
  // board first, through the draft guard: a held-back navigation opens no form. UXR-41: the sheet
  // covers the bar, so the button only opens it.
  function newTicket() {
    if (route.view !== 'board' && !navigate({ view: 'board' })) return;
    setFirstRun(false);
    setCreating(true);
  }
  const selectedCard = selected
    ? [...board.cards.values()].find((c) => c.session_id === selected)
    : undefined;
  const ticketCard = selectedTicket ? board.cards.get(selectedTicket) : undefined;
  // The open queued ticket was claimed: its card has a session now, so show that.
  const claimed = ticketCard?.session_id ?? null;
  if (claimed !== null) {
    setSelectedSession(claimed);
    setSelectedTicket(null);
  }
  const panelOpen = selected !== null || selectedTicket !== null;
  const focused = wide && focus && panelOpen && boardView;
  const exitFocus = useCallback(() => setFocus(false), [setFocus]);
  useFocusEscape(focused, exitFocus);
  // The focus toggle is the board's: on the Archive the panel is just narrower.
  const focusToggle = wide && boardView ? { focus: focused, onToggleFocus: toggleFocus } : {};
  const panelLayout = wide ? ({ layout: 'wide', ...focusToggle } as const) : {};

  return (
    <div
      className={`app${selected || selectedTicket ? ' with-detail' : ''}${mobile ? ' mobile' : ''}${showForm ? ' creating' : ''}${boardView && !mobile ? ' board-view' : ''}${focused ? ' focus' : ''}`}
    >
      <header ref={topbarRef} className={`topbar${compact ? ' compact' : ''}`}>
        {mobile ? (
          <h1>
            <LogoMark />
            <span className="visually-hidden">Conductor</span>
          </h1>
        ) : (
          <h1>Conductor</h1>
        )}
        {/* UXR-27: pages in the bar; account things in the account menu. */}
        <nav className="nav-tabs" aria-label="Main">
          <a
            href={routeHash({ view: 'board' })}
            aria-current={page('board')}
            {...iconOnly('Board')}
          >
            {labelled(LayoutDashboard, 'Board')}
          </a>
          <a
            href={routeHash({ view: 'workflows', workflowId: null })}
            aria-current={page('workflows')}
            {...iconOnly('Workflow')}
          >
            {labelled(Workflow, 'Workflow')}
          </a>
          <a
            href={routeHash({ view: 'machines' })}
            aria-current={page('machines')}
            {...iconOnly('Machines')}
          >
            {labelled(Server, 'Machines')}
          </a>
          {/* ADR-0030: the per-repo check overrides, a page like the others. */}
          <a
            href={routeHash({ view: 'repo-checks', repo: null })}
            aria-current={page('repo-checks')}
            {...iconOnly('Repo checks')}
          >
            {labelled(ListChecks, 'Repo checks')}
          </a>
          {/* UXR-84: the analyst's findings. */}
          <a
            href={routeHash({ view: 'insights' })}
            aria-current={page('insights')}
            {...iconOnly('Insights')}
          >
            {labelled(ChartColumn, 'Insights')}
          </a>
          {/* ADR-0032 / UXR-83: recurring jobs. */}
          <a
            href={routeHash({ view: 'schedules', scheduleId: null })}
            aria-current={page('schedules')}
            {...iconOnly('Schedules')}
          >
            {labelled(CalendarClock, 'Schedules')}
          </a>
          <a
            href={routeHash({ view: 'archive' })}
            aria-current={page('archive')}
            {...iconOnly('Archive')}
          >
            {labelled(Archive, 'Archive')}
          </a>
        </nav>
        {/* UXR-85: ticket search, between the pages and New ticket. */}
        {!guide && <TicketSearch api={api} onOpen={openResult} mobile={mobile} />}
        <button
          type="button"
          className="new-ticket"
          onClick={newTicket}
          aria-haspopup="dialog"
          {...iconOnly('New ticket')}
        >
          {labelled(Plus, 'New ticket')}
        </button>
        {/* The "?": icon-only at every width. */}
        <nav className="nav-tabs help-entry" aria-label="Help">
          <HelpLink aria-label="Help" title="Help">
            <NavIcon icon={CircleHelp} />
          </HelpLink>
        </nav>
        {me && (
          <AccountMenu
            api={api}
            me={me}
            onAdmin={() => navigate({ view: 'admin' })}
            onTour={() => setTour(true)}
            onSignedOut={onSignedOut}
            compact={compact}
            adminCurrent={route.view === 'admin'}
          />
        )}
      </header>
      {/* 11-web-ui §Phone layout: on a phone this is the scroller, below the top bar, so nothing
          scrolls under the status bar (iOS 26 blurs content there). `display: contents` on desktop. */}
      <div className="app-body">
        {error && (
          <p role="alert" className="error banner">
            {error}
          </p>
        )}
        <DiscardDraftConfirm draft={draft} navigate={navigate} />
        {route.view === 'workflows' && (
          <WorkflowsView
            api={api}
            onDirtyChange={draft.setDirty}
            proposalId={route.proposalId ?? null}
            canEditWorkflows={me !== null}
          />
        )}
        {route.view === 'insights' && (
          <InsightsPage api={api} onOpenTicket={openTicket} ticketTitle={ticketTitle} />
        )}
        {route.view === 'machines' && <MachinesPage api={api} ticketTitle={ticketTitle} />}
        {route.view === 'schedules' && (
          <SchedulesPage
            api={api}
            scheduleId={route.scheduleId}
            onOpen={(scheduleId) => navigate({ view: 'schedules', scheduleId })}
          />
        )}
        {route.view === 'repo-checks' && (
          <RepoChecksPage
            api={api}
            repo={route.repo}
            onSelect={(repo) => navigate({ view: 'repo-checks', repo })}
            onDirtyChange={draft.setDirty}
          />
        )}
        {route.view === 'admin' &&
          (me ? <AdminPage api={api} me={me} /> : <p className="loading">Loading…</p>)}
        {guide && (
          <SetupGuide
            api={api}
            first={machineCount === 0}
            onDismiss={() => {
              if (userId !== null) dismiss(userId);
              hideGuide();
            }}
            onCreateTicket={() => {
              hideGuide();
              setCreating(true);
            }}
            onFinish={() => setFirstRun(false)}
          />
        )}
        {tour && (
          <Tour
            name={me?.user.display_name ?? ''}
            onClose={closeTour}
            onSetUpMachine={() => {
              closeTour();
              navigate({ view: 'setup' });
            }}
          />
        )}
        {showForm && (
          <CreateTicketForm
            api={api}
            onCreated={() => setCreating(false)}
            onClose={() => setCreating(false)}
          />
        )}
        <main hidden={(route.view !== 'board' && route.view !== 'archive') || guide}>
          {route.view === 'archive' ? (
            <ArchivePage api={api} onOpen={openResult} />
          ) : (
            <>
              {focused && (
                <TicketList
                  board={board}
                  selectedSessionId={selected}
                  selectedTicketId={selectedTicket}
                  onSelect={setSelected}
                  onSelectTicket={selectTicket}
                  onShowBoard={() => setSelected(null)}
                />
              )}
              {/* UXR-37: hidden, not unmounted, in focus mode: its collapsed columns stay as they were. */}
              <Board
                board={board}
                selectedSessionId={selected}
                onSelect={setSelected}
                selectedTicketId={selectedTicket}
                onSelectTicket={selectTicket}
                api={api}
                loadMore={loadMore}
                loading={loading}
                narrow={wide && panelOpen}
                hidden={focused}
              />
            </>
          )}
          {selectedTicket && !selected && (
            <TicketPanel
              key={selectedTicket}
              api={api}
              ticketId={selectedTicket}
              version={ticketCard?.updated_at ?? ''}
              onClose={() => setSelectedTicket(null)}
              fullScreen={mobile}
              routing={ticketCard?.routing}
              {...focusToggle}
            />
          )}
          {selected && (
            <DetailPanel
              key={selected}
              api={api}
              sessionId={selected}
              {...(selectedCard ? { card: selectedCard } : {})}
              // UX-5: a `card.badge` (e.g. the build-slot wait) doesn't touch updated_at; refetch on it too.
              version={
                selectedCard ? `${selectedCard.updated_at}|${selectedCard.badges.join(',')}` : ''
              }
              onClose={() => setSelected(null)}
              fullScreen={mobile}
              onSelectSession={setSelected}
              {...panelLayout}
            />
          )}
        </main>
      </div>
    </div>
  );
}

/**
 * UXR-37: Escape leaves focus mode (the panel stays open). Not while typing, nor when something
 * else handles Escape first (a menu, a sheet, a dialog).
 */
function useFocusEscape(active: boolean, onEscape: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = document.activeElement;
      if (
        el instanceof HTMLElement &&
        (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [role="menu"], [aria-modal="true"]')) return;
      onEscape();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [active, onEscape]);
}
