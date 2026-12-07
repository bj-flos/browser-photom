import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_INSTANCE,
  asterismRequested,
  normalizeInstance,
  apiKeyHeader,
  observationsUrl,
  summarizeObservation,
  newestFirst,
  formatBytes,
  describeFailure,
  requestJson,
  signInWithPassword,
  signInWithKey,
  userSummary,
  AsterismError,
  isLocalOrigin,
  localApiOrigin,
  countAndSize,
  defaultDateRange,
  inCreatedRange,
  observatoriesOf,
  filterObservations,
  withRetry,
  isAbort,
  downloadWithStall,
} from '../../content/asterism.js';

const ORIGIN = 'https://asterism.example';

function reply(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === undefined) throw new SyntaxError('no body');
      return body;
    },
  };
}

// A fetch that answers from a list of [match, response] pairs in order,
// recording every call.
function scriptedFetch(steps) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, init });
    const step = steps.shift();
    if (!step) throw new Error(`unexpected fetch ${url}`);
    if (step instanceof Error) throw step;
    return step;
  };
  return { fetchFn, calls };
}

test('the default server is production Asterism', () => {
  assert.equal(DEFAULT_INSTANCE, 'https://scheduler.first-light-systems.com');
});

test('?asterism=true turns Asterism mode on; other values leave it off', () => {
  for (const search of ['?asterism=true', '?asterism=TRUE', '?x=1&asterism=1', '?asterism=yes']) {
    assert.equal(asterismRequested(search), true, search);
  }
  for (const search of ['', '?', '?asterism=false', '?asterism=0', '?asterism=', '?other=true', undefined]) {
    assert.equal(asterismRequested(search), false, String(search));
  }
});

test('a server address becomes an https origin', () => {
  assert.deepEqual(normalizeInstance('scheduler.first-light-systems.com'),
    { origin: 'https://scheduler.first-light-systems.com' });
  assert.deepEqual(normalizeInstance(' https://lab.example/observations/ '),
    { origin: 'https://lab.example' });
  assert.deepEqual(normalizeInstance('https://lab.example:8443'), { origin: 'https://lab.example:8443' });
});

test('plain http is allowed only for a server on this machine', () => {
  assert.deepEqual(normalizeInstance('http://localhost:5000'), { origin: 'http://localhost:5000' });
  assert.deepEqual(normalizeInstance('http://127.0.0.1:3000'), { origin: 'http://127.0.0.1:3000' });
  assert.ok(normalizeInstance('http://lab.example').error);
});

test('unusable server addresses are refused with a reason', () => {
  for (const text of ['', '   ', 'ftp://lab.example', 'https://user:pw@lab.example', 'https://']) {
    assert.ok(normalizeInstance(text).error, JSON.stringify(text));
  }
});

test('an API key is sent as HTTP Basic of key_id:secret', () => {
  const encode = (s) => Buffer.from(s).toString('base64');
  const { header } = apiKeyHeader(' nska_0123:nsk_live_abc ', encode);
  assert.equal(header, `Basic ${encode('nska_0123:nsk_live_abc')}`);
});

test('an API key without both halves is refused', () => {
  for (const text of ['', 'nsk_live_abc', ':secret', 'nska_0123:', 'nska_0123: nsk_live_abc']) {
    assert.ok(apiKeyHeader(text, (s) => s).error, JSON.stringify(text));
  }
});

test('the observations request asks for the user\'s own, newest first', () => {
  const url = new URL(observationsUrl(ORIGIN, 'u-1', 2, 50));
  assert.equal(url.origin + url.pathname, `${ORIGIN}/api/v1/observations`);
  assert.equal(url.searchParams.get('created_by'), 'u-1');
  assert.equal(url.searchParams.get('sort'), '-created_at');
  assert.equal(url.searchParams.get('page'), '2');
  assert.equal(url.searchParams.get('limit'), '50');
});

test('an observation is reduced to the fields the panel uses', () => {
  const summary = summarizeObservation({
    _id: 'abc',
    name: 'XO-6 b transit',
    targets: [{ name: 'XO-6' }, { ra: 1 }],
    status: 'completed',
    created_at: '2026-11-01T02:00:00Z',
    assigned_to: { _id: 'o1', name: 'MN-Seestar' },
    project_id: { _id: 'p1', name: 'Seestar' },
    storage: { bytes: 1234, files: 7 },
    secret_field: 'not copied',
  });
  assert.deepEqual(summary, {
    id: 'abc',
    name: 'XO-6 b transit',
    targets: ['XO-6'],
    status: 'completed',
    created_at: '2026-11-01T02:00:00Z',
    observatory: 'MN-Seestar',
    site: { id: 'o1', name: 'MN-Seestar', latitude: null, longitude: null, elevation: null },
    project: 'Seestar',
    files: 7,
    bytes: 1234,
  });
});

test('missing observation fields get safe defaults', () => {
  const summary = summarizeObservation({ _id: 1, total_data_bytes: 10, assigned_to: 'o1' });
  assert.equal(summary.id, '1');
  assert.equal(summary.name, '(unnamed)');
  assert.deepEqual(summary.targets, []);
  assert.equal(summary.observatory, '');
  assert.equal(summary.files, null);
  assert.equal(summary.bytes, 10);
});

test('observations sort newest first, undated last', () => {
  const sorted = newestFirst([
    { id: 'a', created_at: '2026-01-01T00:00:00Z' },
    { id: 'b', created_at: '' },
    { id: 'c', created_at: '2026-06-01T00:00:00Z' },
  ]);
  assert.deepEqual(sorted.map((o) => o.id), ['c', 'a', 'b']);
});

test('sizes are shown in decimal units', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1_500_000), '1.5 MB');
  assert.equal(formatBytes(null), '');
});

test('a fetch that never gets an answer names CORS as a possible cause', () => {
  const text = describeFailure(new AsterismError('Failed to fetch', { network: true }),
    ORIGIN, 'https://mwcraig.github.io');
  assert.match(text, /https:\/\/asterism\.example/);
  assert.match(text, /https:\/\/mwcraig\.github\.io/);
  assert.match(text, /CORS_ORIGIN/);
});

test('a local page failing to reach a remote server is pointed at the dev proxy', () => {
  const err = new AsterismError('Failed to fetch', { network: true });
  assert.match(describeFailure(err, ORIGIN, 'http://localhost:8010'), /asterism_dev_proxy\.mjs/);
  assert.doesNotMatch(describeFailure(err, ORIGIN, 'https://mwcraig.github.io'), /asterism_dev_proxy/);
  assert.doesNotMatch(describeFailure(err, 'http://localhost:8020', 'http://localhost:8020'), /asterism_dev_proxy/);
});

test('isLocalOrigin knows this machine', () => {
  assert.equal(isLocalOrigin('http://localhost:8020'), true);
  assert.equal(isLocalOrigin('http://127.0.0.1:8010'), true);
  assert.equal(isLocalOrigin('http://[::1]:8010'), true);
  assert.equal(isLocalOrigin('https://mwcraig.github.io'), false);
  assert.equal(isLocalOrigin(''), false);
});

test('localApiOrigin finds the local test server, and only that', async () => {
  const answering = (status) => {
    const calls = [];
    const fetchFn = async (url, init) => { calls.push({ url, init }); return { status }; };
    return { calls, fetchFn };
  };
  const proxy = answering(401);
  assert.equal(await localApiOrigin(proxy.fetchFn, 'http://localhost:8020'), 'http://localhost:8020');
  assert.equal(proxy.calls[0].url, 'http://localhost:8020/api/v1/users/me');
  assert.equal(proxy.calls[0].init.credentials, 'omit');

  assert.equal(await localApiOrigin(answering(404).fetchFn, 'http://localhost:8010'), null);
  const remote = answering(401);
  assert.equal(await localApiOrigin(remote.fetchFn, 'https://mwcraig.github.io'), null);
  assert.equal(remote.calls.length, 0);
  const down = async () => { throw new TypeError('Failed to fetch'); };
  assert.equal(await localApiOrigin(down, 'http://localhost:8010'), null);
});

test('HTTP failures are explained by status', () => {
  assert.equal(describeFailure(new AsterismError('Invalid credentials', { status: 401 }), ORIGIN, ''),
    'Invalid credentials');
  assert.match(describeFailure(new AsterismError('x', { status: 429 }), ORIGIN, ''), /Too many attempts/);
});

test('requestJson returns data, never sends cookies, and turns errors into AsterismError', async () => {
  const ok = scriptedFetch([reply(200, { success: true, data: { a: 1 } })]);
  assert.deepEqual(await requestJson(ok.fetchFn, `${ORIGIN}/x`), { a: 1 });
  assert.equal(ok.calls[0].init.credentials, 'omit');

  const bad = scriptedFetch([reply(401, { success: false, error: 'Invalid credentials' })]);
  await assert.rejects(requestJson(bad.fetchFn, `${ORIGIN}/x`),
    (err) => err instanceof AsterismError && err.status === 401 && err.message === 'Invalid credentials');

  const down = scriptedFetch([new TypeError('Failed to fetch')]);
  await assert.rejects(requestJson(down.fetchFn, `${ORIGIN}/x`), (err) => err.network === true);

  const html = scriptedFetch([reply(200, undefined)]);
  await assert.rejects(requestJson(html.fetchFn, `${ORIGIN}/x`), /not the JSON Asterism sends/);
});

test('password sign-in posts email and password, reads the profile, then lists with the bearer token', async () => {
  const user = { _id: 'u-1', email: 'a@b.example', first_name: 'Ada', last_name: 'L' };
  const { fetchFn, calls } = scriptedFetch([
    reply(200, { success: true, data: { accessToken: 'AT', refreshToken: 'RT', user } }),
    reply(200, { success: true, data: { ...user, aavso_observer_code: 'lgeb' } }),
    reply(200, { success: true, data: { observations: [], pagination: { page: 1, pages: 1 } } }),
  ]);
  const { client, user: who } = await signInWithPassword(fetchFn, ORIGIN, 'a@b.example', 'pw');
  assert.equal(who.aavso_observer_code, 'lgeb');
  assert.equal(userSummary(who).observerCode, 'LGEB');
  assert.equal(calls[0].url, `${ORIGIN}/api/v1/auth/login`);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { email: 'a@b.example', password: 'pw' });
  assert.equal(calls[1].url, `${ORIGIN}/api/v1/users/me`);
  assert.equal(calls[1].init.headers.Authorization, 'Bearer AT');

  await client.observations('u-1', 1);
  assert.equal(calls[2].init.headers.Authorization, 'Bearer AT');
  assert.match(calls[2].url, /created_by=u-1/);
});

test('password sign-in still works when the profile cannot be read', async () => {
  const user = { _id: 'u-1', email: 'a@b.example' };
  const { fetchFn } = scriptedFetch([
    reply(200, { success: true, data: { accessToken: 'AT', refreshToken: 'RT', user } }),
    reply(500, { success: false, error: 'boom' }),
  ]);
  const { user: who } = await signInWithPassword(fetchFn, ORIGIN, 'a@b.example', 'pw');
  assert.deepEqual(who, user);
  assert.equal(userSummary(who).observerCode, '');
});

test('an expired session is refreshed once and the request retried', async () => {
  const { fetchFn, calls } = scriptedFetch([
    reply(200, { success: true, data: { accessToken: 'AT1', refreshToken: 'RT1', user: { _id: 'u' } } }),
    reply(200, { success: true, data: { _id: 'u' } }),
    reply(401, { success: false, error: 'Token expired' }),
    reply(200, { success: true, data: { accessToken: 'AT2', refreshToken: 'RT2' } }),
    reply(200, { success: true, data: { observations: [] } }),
  ]);
  const { client } = await signInWithPassword(fetchFn, ORIGIN, 'e', 'p');
  await client.observations('u', 1);
  assert.equal(calls[3].url, `${ORIGIN}/api/v1/auth/refresh`);
  assert.deepEqual(JSON.parse(calls[3].init.body), { refreshToken: 'RT1' });
  assert.equal(calls[4].init.headers.Authorization, 'Bearer AT2');
});

test('API-key sign-in asks the server who the key belongs to', async () => {
  const { fetchFn, calls } = scriptedFetch([
    reply(200, { success: true, data: { _id: 'u-2', username: 'bj' } }),
  ]);
  const { user } = await signInWithKey(fetchFn, ORIGIN, 'Basic abc');
  assert.equal(user._id, 'u-2');
  assert.equal(calls[0].url, `${ORIGIN}/api/v1/users/me`);
  assert.equal(calls[0].init.headers.Authorization, 'Basic abc');
});

test('a key the server does not tie to a user is refused', async () => {
  const { fetchFn } = scriptedFetch([reply(200, { success: true, data: {} })]);
  await assert.rejects(signInWithKey(fetchFn, ORIGIN, 'Basic abc'), /did not say who/);
});

test('the user summary carries no credentials', () => {
  const summary = userSummary({
    _id: 'u', first_name: 'Ada', last_name: 'L', username: 'ada', email: 'a@b.example',
    password_hash: 'x', api_token: 'y',
  });
  assert.deepEqual(summary, {
    id: 'u', name: 'Ada L', username: 'ada', email: 'a@b.example', observerCode: '',
  });
});

test('countAndSize shows a count with its size, or just the count', () => {
  assert.equal(countAndSize(12, 3 * 1024 * 1024), `12 (${formatBytes(3 * 1024 * 1024)})`);
  assert.equal(countAndSize(0, 0), '0');
  assert.equal(countAndSize(5, 0), '5');
});

test('the default Created range is the last 7 days, local', () => {
  assert.deepEqual(defaultDateRange(new Date('2026-12-07T10:00:00')),
    { from: '2026-11-30', to: '2026-12-07' });
});

test('inCreatedRange covers the whole to-day and honours open ends', () => {
  const from = '2026-11-30';
  const to = '2026-12-07';
  assert.equal(inCreatedRange('2026-12-07T23:30:00', from, to), true); // late on the last day
  assert.equal(inCreatedRange('2026-12-08T00:30:00', from, to), false); // the next day
  assert.equal(inCreatedRange('2026-11-29T12:00:00', from, to), false); // before the start
  assert.equal(inCreatedRange('2026-11-30T00:00:00', from, to), true); // the start instant
  assert.equal(inCreatedRange('2000-01-01T00:00:00', '', ''), true); // both ends open
  assert.equal(inCreatedRange('2026-12-03T00:00:00', from, ''), true); // only a start
  assert.equal(inCreatedRange('not a date', from, to), false); // unparseable, bounded
  assert.equal(inCreatedRange('not a date', '', ''), true); // unparseable, unbounded
});

test('observatoriesOf lists distinct observatories, the no-observatory bucket last', () => {
  assert.deepEqual(observatoriesOf([
    { observatory: 'MN-Seestar', site: { id: 'o1' } },
    { observatory: 'MN-Seestar', site: { id: 'o1' } },
    { observatory: 'Eltham College', site: { id: 'o2' } },
    { observatory: '', site: null },
  ]), [
    { id: 'o2', name: 'Eltham College' },
    { id: 'o1', name: 'MN-Seestar' },
    { id: '', name: '(no observatory)' },
  ]);
});

test('filterObservations keeps in-range observations at the chosen observatories', () => {
  const list = [
    { id: 'a', created_at: '2026-12-06T00:00:00', observatory: 'Eltham College', site: { id: 'o2' } },
    { id: 'b', created_at: '2026-10-01T00:00:00', observatory: 'Eltham College', site: { id: 'o2' } },
    { id: 'c', created_at: '2026-12-06T00:00:00', observatory: 'MN-Seestar', site: { id: 'o1' } },
  ];
  const window = { from: '2026-12-01', to: '2026-12-07' };
  assert.deepEqual(filterObservations(list, window).map((o) => o.id), ['a', 'c']);
  assert.deepEqual(
    filterObservations(list, { ...window, observatories: new Set(['o2']) }).map((o) => o.id),
    ['a'],
  );
  assert.deepEqual(filterObservations(list, {}).map((o) => o.id), ['a', 'b', 'c']);
  assert.deepEqual(filterObservations(list, { observatories: new Set() }).map((o) => o.id), []);
});

test('withRetry returns the first success without retrying', async () => {
  let calls = 0;
  const value = await withRetry(() => { calls += 1; return Promise.resolve('ok'); });
  assert.equal(value, 'ok');
  assert.equal(calls, 1);
});

test('withRetry retries a failing attempt up to three times', async () => {
  let calls = 0;
  const value = await withRetry(() => {
    calls += 1;
    if (calls < 3) return Promise.reject(new Error('dropped'));
    return Promise.resolve('ok');
  });
  assert.equal(value, 'ok');
  assert.equal(calls, 3);
});

test('withRetry gives up after three failures, keeping the last error', async () => {
  let calls = 0;
  const attempts = [];
  await assert.rejects(
    withRetry(() => { calls += 1; return Promise.reject(new Error(`fail ${calls}`)); },
      { onAttempt: (n) => attempts.push(n) }),
    /fail 3/,
  );
  assert.equal(calls, 3);
  assert.deepEqual(attempts, [1, 2, 3]);
});

test('withRetry does not retry an abort, and stops when the signal is already aborted', async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(() => { calls += 1; return Promise.reject(new AsterismError('stopped', { aborted: true })); }),
    (err) => isAbort(err),
  );
  assert.equal(calls, 1); // aborted on the first attempt, no retry

  let touched = false;
  const aborted = { aborted: true };
  await assert.rejects(
    withRetry(() => { touched = true; return Promise.resolve('x'); }, { signal: aborted }),
    (err) => isAbort(err),
  );
  assert.equal(touched, false); // never ran, the signal was already aborted
});

test('isAbort recognises both an AbortError and an aborted AsterismError', () => {
  assert.equal(isAbort(new AsterismError('x', { aborted: true })), true);
  assert.equal(isAbort({ name: 'AbortError' }), true);
  assert.equal(isAbort(new AsterismError('x', { network: true })), false);
  assert.equal(isAbort(null), false);
});

// A download attempt that rejects when its signal is aborted, as fetch does.
function abortableMake(onSignal = () => {}) {
  return (signal) => new Promise((resolve, reject) => {
    onSignal(signal, resolve);
    signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
}

test('downloadWithStall returns the result and re-arms the watchdog on each byte', async () => {
  let arms = 0;
  const make = async (signal, onProgress) => { onProgress(10); onProgress(33); return 'zip'; };
  const result = await downloadWithStall(make, {
    setTimer: () => { arms += 1; return arms; },
    clearTimer: () => {},
  });
  assert.equal(result, 'zip');
  assert.equal(arms, 3); // armed once at the start, then on each of two bytes
});

test('a stalled download is aborted and reported as a retryable network error', async () => {
  let fire;
  const make = abortableMake();
  const promise = downloadWithStall(make, {
    stallMs: 50,
    label: 'The download of Canopus',
    setTimer: (fn) => { fire = fn; return 1; },
    clearTimer: () => {},
  });
  fire(); // the watchdog times out: no byte arrived
  await assert.rejects(promise, (err) => err instanceof AsterismError
    && err.network === true && !err.aborted && /stalled/.test(err.message));
});

test('a stalled download retried by withRetry restarts and can then succeed', async () => {
  let attempt = 0;
  const value = await withRetry(
    () => {
      attempt += 1;
      const make = attempt < 2 ? abortableMake() : async () => 'zip';
      let fire;
      const p = downloadWithStall(make, { setTimer: (fn) => { fire = fn; return 1; }, clearTimer: () => {} });
      if (attempt < 2) fire(); // only the first attempt stalls; later ones resolve
      return p;
    },
    { attempts: 3 },
  );
  assert.equal(value, 'zip');
  assert.equal(attempt, 2);
});

test('a user abort during a download is reported as an abort, not retried', async () => {
  const user = new AbortController();
  const make = abortableMake();
  const promise = downloadWithStall(make, {
    signal: user.signal,
    setTimer: () => 1,
    clearTimer: () => {},
  });
  user.abort();
  await assert.rejects(promise, (err) => isAbort(err) && err.aborted === true);
});

test('downloadWithStall does not start when its signal is already aborted', async () => {
  const user = new AbortController();
  user.abort();
  const make = abortableMake();
  await assert.rejects(
    downloadWithStall(make, { signal: user.signal, setTimer: () => 1, clearTimer: () => {} }),
    (err) => isAbort(err),
  );
});
