import { configure } from '@testing-library/react';

// A full run loads the CPUs, and jsdom renders of the whole App then take seconds (see the web
// project's testTimeout in vitest.config.ts). testing-library's findBy*/waitFor give up after 1 s
// by default, which failed a different App-level test each gate run (SchedulesPage, App search,
// WorkflowsView save) while each passes alone. 5 s stays well inside the 15 s test timeout.
configure({ asyncUtilTimeout: 5000 });
