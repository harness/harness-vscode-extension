import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessClient } from '../api/harnessClient';
import { getExecutionSto } from '../api/stoService';
import { executionCounts, mapStoResults, scannerDetails, severityCounts } from '../api/stoScan';
import { isCurrentStoResult, securityTabState } from '../ui/webview/executionStoState';
import { ExecutionStoLoader, type StoSelectionResult } from './executionStoLoader';

const scope = { accountIdentifier: 'example-account', orgIdentifier: 'example-org', projectIdentifier: 'example-project' };
const createClient = () => new HarnessClient({
  ...scope, baseUrl: 'https://example.harness.io', apiKey: 'test-placeholder', pollingIntervalSeconds: 10, diffAwareSTO: false,
});
const fail = (error: unknown) => assert.fail(String(error));
const issueCounts = {
  totalActive: 14, totalExempted: 2, totalPending: 1, totalRemediated: 3,
  new: { active: 6, critical: 0, high: 5, medium: 1, low: 0, info: 0, ignored: 1 },
  existing: { active: 8, critical: 1, high: 4, medium: 2, low: 1, info: 0 },
  remediated: { active: 3, high: 3 },
};
const empty = mapStoResults(undefined, [], []);
const selection = (id: number, planExecutionId = 'run-a') => ({ requestId: id, planExecutionId });

test('uses execution counts, including new critical/high and exemptions, without summing scanners', async t => {
  const calls: Array<{ path: string; query: URLSearchParams }> = [];
  t.mock.method(global, 'fetch', async (input: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
    calls.push({ path: pathname, query: searchParams });
    assert.equal(init.method, 'GET');
    assert.ok(new Headers(init.headers).has('x-api-key'));
    if (pathname.endsWith('/issues')) return Response.json({ counts: issueCounts, issues: ['omitted from summary'] });
    if (pathname.endsWith('/steps')) return Response.json({ steps: [
      { scanId: 'first', scanToolName: 'First' }, { scanId: 'second', scanToolName: 'Second' },
      { scanId: 'unmatched-step', scanToolName: 'Unmatched step' },
    ] });
    return searchParams.has('page')
      ? Response.json({ results: [{ id: 'first', status: 'Succeeded', metadata: { scannerConsoleUrl: 'https://scanner.example.com/scan' } }] })
      : Response.json({ pagination: { totalPages: 2 }, results: [
        { id: 'second', status: 'Running' }, { id: 'unmatched-scan', productPrettyName: 'Unmatched scan', status: 'Failed' },
      ] });
  });
  const client = createClient();
  const summary = await getExecutionSto(client, scope, 'run-a', new AbortController().signal);
  assert.deepEqual(calls.map(c => c.path), [
    '/gateway/sto/api/v2/frontend/pipeline-security/v2/issues', '/gateway/sto/api/v2/frontend/pipeline-security/steps',
    '/gateway/sto/api/v2/scans', '/gateway/sto/api/v2/scans',
  ]);
  assert.equal(calls[0].query.get('pageSize'), '1');
  for (const { query } of calls) {
    assert.equal(query.get('executionId'), 'run-a');
    assert.equal(query.get('accountId'), scope.accountIdentifier);
  }
  assert.equal(calls[1].query.get('orgId'), scope.orgIdentifier);
  assert.equal(calls[1].query.get('projectId'), scope.projectIdentifier);
  assert.equal(calls[3].query.get('page'), '1');
  assert.deepEqual(summary.scanners.map(({ name, status }) => [name, status]), [
    ['First', 'Succeeded'], ['Second', 'Running'], ['Unmatched step', undefined], ['Unmatched scan', 'Failed'],
  ]);
  assert.equal(summary.scanners[0].consoleUrl, 'https://scanner.example.com/scan');
  assert.ok(summary.scanners.every(s => s.total === undefined && s.new === undefined));
  assert.deepEqual(summary.counts, issueCounts);
  assert.deepEqual(executionCounts(summary.counts), { active: 14, total: 16, newActive: 6, newTotal: 7, newCriticalHigh: 5 });
  assert.deepEqual(severityCounts(summary.counts, 'high'), { total: 9, new: 5 });
  assert.deepEqual(severityCounts(summary.counts, 'exempted'), { total: 2, new: 1 });
});

test('distinguishes missing counts, a recorded scan with zero findings, and an empty HTTP 200', async t => {
  const counts = { totalActive: 0, new: { critical: 0 }, existing: { critical: 0, high: 0 } };
  assert.deepEqual(severityCounts(counts, 'critical'), { total: 0, new: 0 });
  assert.deepEqual(severityCounts(counts, 'high'), { total: undefined, new: undefined });
  assert.equal(executionCounts(counts).newCriticalHigh, undefined);
  assert.equal(mapStoResults(counts, [], []).recorded, false);
  assert.equal(mapStoResults(counts, [], [{ id: 'zero', status: 'Succeeded' }]).recorded, true);
  t.mock.method(global, 'fetch', async () => new Response('', { status: 200 }));
  const client = createClient();
  assert.deepEqual(await getExecutionSto(client, scope, 'run-a', new AbortController().signal), empty);
});

test('preserves only explicit scanner graph evidence and joins legacy metadata by scan ID', () => {
  const summary = mapStoResults(issueCounts, [{ scanId: 'scan', scanToolName: 'Canonical name' }], [{ id: 'scan', status: 'Succeeded' }]);
  const { scanners, running, skipped } = scannerDetails(summary, {
    nodeMap: {
      scan: { name: 'Generic node', stepType: 'Run', status: 'SUCCESS', outcomes: { output: { outputVariables: {
        JOB_ID: 'scan', CRITICAL: '30', HIGH: '29', MEDIUM: '0', LOW: '0', INFO: '0', SCANNER_CONSOLE_URL: 'https://scanner.example.com/legacy',
        NEW_CRITICAL: '11', NEW_HIGH: '9', NEW_MEDIUM: '0', NEW_LOW: '0', NEW_INFO: '0',
      } } } },
      active: { name: 'Active', stepType: 'Gitleaks', status: 'ASYNC_WAITING' },
      skipped: { name: 'Skipped', stepType: 'Zap', status: 'SKIPPED' },
    },
  });
  assert.deepEqual(scanners[0], { scanId: 'scan', name: 'Canonical name', status: 'Succeeded', total: 59, new: 20, consoleUrl: 'https://scanner.example.com/legacy' });
  assert.equal(scanners[1].total, undefined);
  assert.equal(executionCounts(summary.counts).total, 16);
  assert.equal(running, true);
  assert.equal(skipped, false);
  assert.equal(scannerDetails(empty, { nodeMap: { step: { name: 'Failed', stepType: 'Zap', status: 'FAILED' } } }).skipped, false);
  assert.equal(scannerDetails(empty, { nodeMap: { step: { name: 'Skipped', stepType: 'Zap', status: 'SKIPPED' } } }).skipped, true);
  assert.equal(scannerDetails(empty, undefined).skipped, false);
});

test('any required request failing hides Security and falls back only when that tab was selected', async t => {
  for (const failingEndpoint of ['/issues', '/steps', '/scans']) {
    await t.test(failingEndpoint, async t => {
      t.mock.method(global, 'fetch', async (input: string) => new URL(input).pathname.endsWith(failingEndpoint)
        ? new Response('test response ignored', { status: 403 }) : Response.json({}));
      const client = createClient();
      const message = await new Promise<StoSelectionResult>(resolve => {
        const loader = new ExecutionStoLoader((id, signal) => getExecutionSto(client, scope, id, signal), resolve, () => {});
        loader.update(selection(1), true);
      });
      assert.equal(message.result.state, 'unavailable');
      assert.deepEqual(securityTabState('sec', message.result), { visible: false, activeTab: 'pipeline' });
      assert.deepEqual(securityTabState('ci', message.result), { visible: false, activeTab: 'ci' });
      assert.deepEqual(securityTabState('sec'), { visible: true, activeTab: 'sec' });
    });
  }
});

test('drops late results on switch or reopen, even if the request ignores cancellation', async () => {
  const pending: Array<{ signal: AbortSignal; resolve: (value: typeof empty) => void }> = [];
  const messages: StoSelectionResult[] = [];
  const loader = new ExecutionStoLoader((_id, signal) => new Promise(resolve => pending.push({ signal, resolve })),
    msg => messages.push(msg), fail);
  loader.update(selection(1), true);
  loader.update(selection(2, 'run-b'), true);
  loader.update(selection(3), true);
  assert.ok(pending[0].signal.aborted && pending[1].signal.aborted);
  pending[0].resolve(empty);
  pending[2].resolve(empty);
  pending[1].resolve(empty);
  await Promise.resolve();
  assert.deepEqual(messages.map(m => m.requestId), [3]);
  assert.equal(isCurrentStoResult(selection(3), { ...messages[0], requestId: 1 }), false);
  assert.equal(isCurrentStoResult(selection(3), { ...messages[0], planExecutionId: 'run-b' }), false);
  assert.equal(isCurrentStoResult(selection(3), messages[0]), true);
});

test('deduplicates running refresh, waits for the interval, and takes one terminal snapshot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let resolveBatch!: (value: typeof empty) => void;
  let calls = 0;
  const loader = new ExecutionStoLoader(() => new Promise(resolve => { calls++; resolveBatch = resolve; }),
    () => {}, fail, 30_000, 15_000);
  const key = selection(1);
  loader.update(key, false);
  loader.update(key, false);
  assert.equal(calls, 1);
  resolveBatch(empty);
  await Promise.resolve();
  t.mock.timers.tick(29_999);
  loader.update(key, false);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  loader.update(key, false);
  loader.update(key, true);
  assert.equal(calls, 2);
  resolveBatch(empty);
  await Promise.resolve();
  t.mock.timers.tick(30_000);
  assert.equal(calls, 3);
  resolveBatch(empty);
  await Promise.resolve();
  t.mock.timers.tick(30_000);
  loader.update(key, true);
  assert.equal(calls, 3);
});

test('times out a stalled batch and does not loop on errors for the same selection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let calls = 0;
  const updates: StoSelectionResult[] = [];
  const loader = new ExecutionStoLoader((_id, signal) => new Promise((_resolve, reject) => {
    calls++;
    signal.addEventListener('abort', () => reject(new Error('timeout')));
  }), message => updates.push(message), () => {});
  const key = selection(1);
  loader.update(key, false);
  t.mock.timers.tick(15_000);
  await Promise.resolve();
  assert.equal(updates[0].result.state, 'unavailable');
  t.mock.timers.tick(60_000);
  loader.update(key, true);
  assert.equal(calls, 1);
});
