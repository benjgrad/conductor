#!/usr/bin/env node
// Process-boundary fake `codex app-server` (ADR-0051), for the daemon's CodexDriver tests. Run as
// `node fake-codex.mjs app-server`. Speaks the app-server's stdio JSON-RPC (no `jsonrpc` member)
// as far as the driver uses it, and calls conductor's tools over real MCP (the
// `config.mcp_servers.conductor.url` of thread/start), like fake-claude.mjs.
//
// Scenario: FAKE_CODEX_SCENARIO (JSON), an array of turns; a turn is an array of actions:
//   {"say": text}               item/completed agentMessage
//   {"exec": command}           item/commandExecution/requestApproval, then the item, whose
//                               aggregatedOutput is "decision=<the client's decision>"
//   {"edit": grantRoot|null}    item/fileChange/requestApproval, then the item
//   {"ask_user": question}      MCP tools/call ask_user
//   {"complete_state": object}  MCP tools/call complete_state ("$input" = this turn's input text)
//   {"tokens": {input, cached, output}}  thread/tokenUsage/updated (cumulative)
//   {"rate_limits": object}     account/rateLimits/updated with that `rateLimits`
//   {"fail": codexErrorInfo}    end the turn as failed with that error
//   {"await_interrupt": true}   wait for turn/interrupt, then end the turn as interrupted
// Turns past the end of the scenario just complete.
// FAKE_CODEX_LOG (path): every message received is appended as a line of JSON.

import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

if (process.argv[2] !== 'app-server') {
  process.stderr.write('fake-codex: only `app-server` is supported\n');
  process.exit(2);
}

const THREAD = '019b2c3d-4e5f-7a8b-9c0d-1e2f3a4b5c6d';
const scenario = JSON.parse(process.env.FAKE_CODEX_SCENARIO ?? '[]');
const log = process.env.FAKE_CODEX_LOG;

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const notify = (method, params) => send({ method, params });

let mcp;
let mcpUrl;
let turnN = 0;
let nextServerId = 1;
const waiting = new Map(); // server request id → resolve
let interrupted = null; // resolve of an await_interrupt

async function callTool(name, args) {
  if (!mcp) {
    mcp = new Client({ name: 'fake-codex', version: '0.0.0' });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
  }
  return mcp.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
}

function ask(method, params) {
  const id = `s${nextServerId++}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function playTurn(turnId, text) {
  const actions = scenario[turnN++] ?? [];
  notify('turn/started', { threadId: THREAD, turn: { id: turnId, status: 'inProgress' } });
  let status = 'completed';
  let error = null;
  for (const a of actions) {
    if (a.item) notify('item/completed', { threadId: THREAD, turnId, item: a.item });
    if (a.say !== undefined) {
      notify('item/completed', {
        threadId: THREAD,
        turnId,
        item: { type: 'agentMessage', id: `m${turnN}`, text: a.say },
      });
    }
    if (a.exec !== undefined) {
      const r = await ask('item/commandExecution/requestApproval', {
        kind: 'command',
        threadId: THREAD,
        turnId,
        itemId: `c${turnN}`,
        startedAtMs: Date.now(),
        environmentId: null,
        command: a.exec,
        cwd: process.cwd(),
      });
      const item = { type: 'commandExecution', id: `c${turnN}`, command: a.exec };
      notify('item/started', { threadId: THREAD, turnId, item });
      notify('item/completed', {
        threadId: THREAD,
        turnId,
        item: { ...item, aggregatedOutput: `decision=${r.result?.decision}`, exitCode: 0 },
      });
    }
    if (a.edit !== undefined) {
      await ask('item/fileChange/requestApproval', {
        threadId: THREAD,
        turnId,
        itemId: `f${turnN}`,
        startedAtMs: Date.now(),
        grantRoot: a.edit,
      });
    }
    if (a.ask_user !== undefined) await callTool('ask_user', { question: a.ask_user });
    if (a.complete_state !== undefined) {
      const result = JSON.parse(JSON.stringify(a.complete_state).replaceAll('$input', text));
      await callTool('complete_state', { result });
    }
    if (a.tokens !== undefined) {
      const t = {
        totalTokens: a.tokens.input + a.tokens.output,
        inputTokens: a.tokens.input,
        cachedInputTokens: a.tokens.cached ?? 0,
        cacheWriteInputTokens: 0,
        outputTokens: a.tokens.output,
        reasoningOutputTokens: 0,
      };
      notify('thread/tokenUsage/updated', {
        threadId: THREAD,
        turnId,
        tokenUsage: { total: t, last: t, modelContextWindow: 400000 },
      });
    }
    if (a.rate_limits !== undefined) {
      notify('account/rateLimits/updated', { rateLimits: a.rate_limits });
    }
    if (a.fail !== undefined) {
      status = 'failed';
      error = { message: `fake: ${a.fail}`, codexErrorInfo: a.fail, additionalDetails: null };
      break;
    }
    if (a.await_interrupt) {
      await new Promise((resolve) => (interrupted = resolve));
      status = 'interrupted';
      break;
    }
  }
  notify('turn/completed', { threadId: THREAD, turn: { id: turnId, status, error } });
}

let queue = Promise.resolve();
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.trim() === '') return;
  const msg = JSON.parse(line);
  if (log) appendFileSync(log, `${line}\n`);
  if (msg.method === undefined) {
    // A response to one of our requests.
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
    return;
  }
  const p = msg.params ?? {};
  switch (msg.method) {
    case 'initialize':
      send({ id: msg.id, result: { userAgent: 'fake-codex/0.0.0', platformOs: process.platform } });
      return;
    case 'initialized':
      return;
    case 'config/read':
      send({ id: msg.id, result: { config: { mcp_servers: { other: { enabled: true } } } } });
      return;
    case 'thread/start':
    case 'thread/resume':
      mcpUrl = p.config?.mcp_servers?.conductor?.url;
      if (msg.method === 'thread/resume' && p.threadId !== THREAD) {
        send({
          id: msg.id,
          error: { code: -32600, message: `no rollout found for ${p.threadId}` },
        });
        return;
      }
      send({ id: msg.id, result: { thread: { id: THREAD }, model: 'gpt-5-codex' } });
      return;
    case 'turn/start': {
      const turnId = `turn-${turnN + 1}`;
      send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
      const text = (p.input ?? []).map((i) => i.text).join('\n');
      queue = queue.then(() => playTurn(turnId, text));
      return;
    }
    case 'turn/steer':
      send({ id: msg.id, result: { turnId: p.expectedTurnId } });
      return;
    case 'turn/interrupt':
      send({ id: msg.id, result: {} });
      interrupted?.();
      interrupted = null;
      return;
    default:
      send({ id: msg.id, error: { code: -32601, message: `fake: no ${msg.method}` } });
  }
});
rl.on('close', async () => {
  await queue;
  await mcp?.close();
  process.exit(0);
});
