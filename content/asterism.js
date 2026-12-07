// Asterism mode: sign in to an Asterism server, pick observations, and either
// import Asterism's own star files or download the frames and photometer
// them here.
//
// Active only when the page is opened with ?asterism=true, and even then the
// page shows only a "Use Asterism" button until the user clicks it: without
// the click they get the plain Seestar photometry page. The panel is the
// `AsterismPanel` anywidget (asterism.py); everything here runs in the page.
//
// Credentials never leave this file's closures. The password, the API key and
// the session tokens are sent only to the Asterism server the user chose, are
// not stored (no localStorage, no cookies), and are never put on the widget
// model -- so they never reach the Python kernel, the tester reports or the
// saved widget state. What the kernel gets is the chosen server's origin, who
// is signed in, their AAVSO observer code, the site of the picked
// observations, the picked observations themselves, and the downloaded files.
//
// The API (Asterism server, packages/server/src):
//   POST /api/v1/auth/login    {email, password} -> data.{accessToken, refreshToken, user}
//   POST /api/v1/auth/refresh  {refreshToken}     -> data.{accessToken, refreshToken}
//   GET  /api/v1/users/me                         -> data (the user; accepts an API key)
//   GET  /api/v1/observations?created_by=&sort=-created_at&page=&limit=
//        -> data.{observations, pagination:{page, limit, total, pages}}
//        (assigned_to is the observatory: {_id, name, code, location:
//        {latitude, longitude, altitude_meters}})
//   GET  /api/v1/user-files/observation/:id?page=&limit=
//        -> data.{files:[{_id, filename, file_type: 'fits'|'starlist'}],
//                 file_type_counts, file_type_bytes, zip_limits}
//        (the counts and byte totals cover the whole observation, whatever
//        the page size)
//   GET  /api/v1/observations/:id/download.zip?format=raw
//        -> the observation's frames and star files, one ZIP (stored)
//   POST /api/v1/user-files/download/ {fileIds, format: 'zip'}  (slash: see filesZip)
//        -> just those files, one ZIP (deflated)
// Sessions send `Authorization: Bearer <accessToken>`; a user API key is
// HTTP Basic, base64("<key_id>:<secret>"), the "key_id:secret" form Asterism
// shows once when the key is made. `created_by` is always sent: without it
// an admin's list is every user's observations.
//
// The browser only lets the page read the server's answers if the server
// allows this page's origin (its CORS_ORIGIN setting). When it does not, a
// fetch fails with a bare TypeError, indistinguishable from the server being
// unreachable, so the message names both causes (`describeFailure`).

export const DEFAULT_INSTANCE = 'https://scheduler.first-light-systems.com';
export const INSTANCE_KEY = 'browser-photom:asterism:instance:v1';
export const PAGE_SIZE = 50;
// The drop zone's listener (dropzone.js); the modules load separately, so
// the string is spelled out in both and a test pins them together.
export const ASTERISM_FRAMES_EVENT = 'browser-photom:asterism-frames';
const FILES_PAGE = 1000;
// Abort a download attempt that goes this long without a byte: a stalled
// stream (connection half-open) never errors or ends on its own, so without
// this it hangs forever. A fresh attempt then restarts it from the top.
export const DOWNLOAD_STALL_MS = 60000;
// Batch the downloaded bytes into a Blob every this many, so the browser can
// move a multi-gigabyte download out of the page's memory as it arrives.
const BLOB_BATCH_BYTES = 16 * 1024 * 1024;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True when the page's query string asks for Asterism mode. */
export function asterismRequested(search) {
  const value = new URLSearchParams(search || '').get('asterism');
  return value !== null && ['true', '1', 'yes'].includes(value.trim().toLowerCase());
}

/**
 * Turn what the user typed into a server origin.
 *
 * Returns {origin} or {error}. A bare host gets https://. Only https is
 * accepted, except for a server on this machine (localhost, 127.0.0.1,
 * [::1]), which may be http. Any path is dropped: the API is always at
 * <origin>/api/v1.
 */
export function normalizeInstance(text) {
  let raw = (text || '').trim();
  if (!raw) return { error: 'Enter the address of the Asterism server.' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch (err) {
    return { error: `“${text.trim()}” is not a web address.` };
  }
  if (url.username || url.password) {
    return { error: 'Leave the sign-in out of the address; use the fields below.' };
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol === 'http:' && !local) {
    return { error: 'The server address must start with https:// (http:// only for localhost).' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { error: 'The server address must start with https://.' };
  }
  return { origin: url.origin };
}

/**
 * Parse an Asterism user API key as Asterism shows it: "key_id:secret".
 *
 * Returns {header} (the Authorization value) or {error}.
 */
export function apiKeyHeader(text, encode = (s) => globalThis.btoa(s)) {
  const raw = (text || '').trim();
  const colon = raw.indexOf(':');
  if (colon <= 0 || colon === raw.length - 1) {
    return {
      error: 'Paste the whole key as Asterism showed it, '
        + 'in the form key_id:secret (nska_…:nsk_live_…).',
    };
  }
  if (/\s/.test(raw)) return { error: 'The API key cannot contain spaces.' };
  return { header: `Basic ${encode(raw)}` };
}

/** The observations list URL: the user's own, newest first. */
export function observationsUrl(origin, userId, page, limit = PAGE_SIZE) {
  const params = new URLSearchParams({
    created_by: userId,
    sort: '-created_at',
    page: String(page),
    limit: String(limit),
  });
  return `${origin}/api/v1/observations?${params}`;
}

function nameOf(ref) {
  if (ref && typeof ref === 'object') return ref.name || ref.code || '';
  return '';
}

function finite(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isFinite(n) ? n : null;
}

/**
 * The observatory an observation ran at, as a site: {id, name, latitude,
 * longitude, elevation}, the coordinates null when Asterism did not send
 * them. null when the observation has no observatory.
 */
export function siteOf(observatory) {
  if (!observatory) return null;
  if (typeof observatory !== 'object') return { id: String(observatory), name: '', latitude: null, longitude: null, elevation: null };
  const location = observatory.location && typeof observatory.location === 'object' ? observatory.location : {};
  return {
    id: String(observatory._id ?? observatory.id ?? ''),
    name: observatory.name || observatory.code || '',
    latitude: finite(location.latitude),
    longitude: finite(location.longitude),
    elevation: finite(location.altitude_meters),
  };
}

/** The fields of an observation the panel shows and hands to the kernel. */
export function summarizeObservation(obs) {
  const targets = Array.isArray(obs.targets) ? obs.targets : [];
  const storage = obs.storage && typeof obs.storage === 'object' ? obs.storage : {};
  return {
    id: String(obs._id ?? obs.id ?? ''),
    name: obs.name || '(unnamed)',
    targets: targets.map((t) => (t && t.name) || '').filter(Boolean),
    status: obs.status || '',
    created_at: obs.created_at || '',
    observatory: nameOf(obs.assigned_to),
    site: siteOf(obs.assigned_to),
    project: nameOf(obs.project_id),
    files: Number.isFinite(storage.files) ? storage.files : null,
    bytes: Number.isFinite(storage.bytes) ? storage.bytes
      : (Number.isFinite(obs.total_data_bytes) ? obs.total_data_bytes : null),
  };
}

/**
 * The one site a selection of observations was made at.
 *
 * Returns {site} for a selection from a single observatory (or {site: null}
 * for an empty selection), or {error} when the observations come from more
 * than one observatory, or one has no observatory: a run uses one site's
 * latitude, longitude and elevation for every frame.
 */
export function commonSite(selection) {
  if (selection.length === 0) return { site: null };
  const missing = selection.filter((o) => !o.site || !o.site.id);
  if (missing.length > 0) {
    return { error: `${missing.map((o) => o.name).join(', ')} ${missing.length === 1 ? 'has' : 'have'} no observatory in Asterism, so the site is unknown.` };
  }
  const sites = new Map();
  for (const o of selection) {
    if (!sites.has(o.site.id)) sites.set(o.site.id, o.site);
  }
  if (sites.size > 1) {
    const names = [...sites.values()].map((s) => s.name || s.id);
    return {
      error: `The selected observations were made at ${sites.size} different sites (${names.join(', ')}). `
        + 'Pick observations from one site at a time.',
    };
  }
  return { site: [...sites.values()][0] };
}

/** Newest first by created_at; anything without a date goes last. */
export function newestFirst(list) {
  const time = (o) => {
    const t = Date.parse(o.created_at);
    return Number.isNaN(t) ? -Infinity : t;
  };
  return [...list].sort((a, b) => time(b) - time(a));
}

/** YYYY-MM-DD for a Date, in local time (what a date input shows). */
function isoDate(d) {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * The default Created range: the last 7 days, as {from, to} date strings
 * (YYYY-MM-DD, local time). `to` is today; `from` is seven days earlier.
 */
export function defaultDateRange(now = new Date()) {
  const from = new Date(now);
  from.setDate(from.getDate() - 7);
  return { from: isoDate(from), to: isoDate(now) };
}

/**
 * Is `createdAt` (an ISO timestamp) within [from, to]? `from` and `to` are
 * YYYY-MM-DD strings read as local midnight, either empty for an open end;
 * `to` includes the whole of its day. An unparseable timestamp is in range
 * only when both ends are open.
 */
export function inCreatedRange(createdAt, from, to) {
  const t = Date.parse(createdAt);
  if (Number.isNaN(t)) return !from && !to;
  if (from) {
    const start = Date.parse(`${from}T00:00:00`);
    if (!Number.isNaN(start) && t < start) return false;
  }
  if (to) {
    const end = Date.parse(`${to}T00:00:00`);
    if (!Number.isNaN(end) && t >= end + 86400000) return false;
  }
  return true;
}

/** A stable key for an observation's observatory ('' when it has none). */
function observatoryKey(obs) {
  return obs.site && obs.site.id ? obs.site.id : '';
}

/**
 * The distinct observatories in a list of observations, for the filter:
 * [{id, name}], by name, with the "(no observatory)" bucket (id '') last.
 */
export function observatoriesOf(list) {
  const seen = new Map();
  for (const obs of list) {
    const id = observatoryKey(obs);
    if (!seen.has(id)) seen.set(id, obs.observatory || '(no observatory)');
  }
  const entries = [...seen.entries()].map(([id, name]) => ({ id, name }));
  entries.sort((a, b) => {
    if (a.id === '') return 1;
    if (b.id === '') return -1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

/**
 * The observations that pass the filter: created within [from, to] and at one
 * of the chosen observatories. `observatories` is a Set of ids from
 * observatoriesOf; null means every observatory is allowed.
 */
export function filterObservations(list, { from = '', to = '', observatories = null } = {}) {
  return list.filter((obs) => {
    if (!inCreatedRange(obs.created_at, from, to)) return false;
    if (observatories && !observatories.has(observatoryKey(obs))) return false;
    return true;
  });
}

/** "1.2 GB" etc., or '' for an unknown size. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

/** True when `origin` (an origin string) is a server on this machine. */
export function isLocalOrigin(origin) {
  try {
    return LOCAL_HOSTS.has(new URL(origin).hostname);
  } catch (err) {
    return false;
  }
}

/**
 * The page's own origin when it also answers the Asterism API, else null.
 *
 * Only for a page served from this machine: the local test server
 * (scripts/asterism_dev_proxy.mjs) serves the dashboard and proxies /api/v1
 * to a real Asterism server on one origin, which is how a local build talks
 * to production without production's CORS_ORIGIN listing localhost. An
 * unauthenticated /api/v1/users/me answers 401 there; a plain static server
 * answers 404. The probe sends no credentials.
 */
export async function localApiOrigin(fetchFn, pageOrigin, timeoutMs = 3000) {
  if (!pageOrigin || !isLocalOrigin(pageOrigin)) return null;
  try {
    const init = { credentials: 'omit' };
    if (globalThis.AbortSignal && AbortSignal.timeout) init.signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchFn(`${pageOrigin}/api/v1/users/me`, init);
    return response.status === 401 ? pageOrigin : null;
  } catch (err) {
    return null;
  }
}

/** "12 (3.4 MB)": a file count with its size; just the count when none. */
export function countAndSize(count, bytes) {
  const n = String(count || 0);
  return count && bytes ? `${n} (${formatBytes(bytes)})` : n;
}

/** An error carrying the HTTP status and the server's own message. */
export class AsterismError extends Error {
  constructor(message, { status = null, network = false, aborted = false } = {}) {
    super(message);
    this.name = 'AsterismError';
    this.status = status;
    this.network = network;
    // True when the user stopped the request, so it is not retried.
    this.aborted = aborted;
  }
}

/** True for an error that means the user aborted the request. */
export function isAbort(err) {
  return Boolean(err) && (err.aborted === true || err.name === 'AbortError');
}

/**
 * Run `attempt` until it resolves, retrying up to `attempts` times.
 *
 * A failed attempt is tried again; an abort (the user stopping the download)
 * is not. `onAttempt(n, attempts)` is called before each try, so the caller
 * can say "Retrying…". Rejects with the last error once the tries run out.
 */
export async function withRetry(attempt, { attempts = 3, signal, onAttempt = () => {} } = {}) {
  let lastError;
  for (let n = 1; n <= attempts; n += 1) {
    if (signal && signal.aborted) throw new AsterismError('The download was stopped.', { aborted: true });
    onAttempt(n, attempts);
    try {
      return await attempt(n);
    } catch (err) {
      if (isAbort(err)) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

/**
 * Run one download, aborting it if it stalls (no byte for `stallMs`).
 *
 * `make(attemptSignal, onProgress)` starts the download and resolves to its
 * result; it must pass `attemptSignal` to fetch and call `onProgress(bytes)`
 * as bytes arrive. A watchdog, re-armed on every byte, aborts the attempt
 * when the stream goes quiet; that is reported as a retryable network error,
 * not an abort, so withRetry tries again. A `signal` the caller aborts (the
 * user's Abort button) throws an abort instead, which is not retried. The
 * timer functions are injectable for testing.
 */
export async function downloadWithStall(make, {
  stallMs = DOWNLOAD_STALL_MS, signal, onProgress = () => {}, label = 'The download',
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id),
} = {}) {
  if (signal && signal.aborted) throw new AsterismError('The download was stopped.', { aborted: true });
  const controller = new AbortController();
  let stalled = false;
  let timer = null;
  const arm = () => {
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => { stalled = true; controller.abort(); }, stallMs);
  };
  const onUserAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onUserAbort);
  arm();
  try {
    return await make(controller.signal, (received) => { arm(); onProgress(received); });
  } catch (err) {
    if (signal && signal.aborted) throw new AsterismError('The download was stopped.', { aborted: true });
    if (stalled) {
      throw new AsterismError(`${label} stalled — no data for ${Math.round(stallMs / 1000)} s.`, { network: true });
    }
    throw err;
  } finally {
    if (timer !== null) clearTimer(timer);
    if (signal) signal.removeEventListener('abort', onUserAbort);
  }
}

/** What to tell the user about a failed request to `origin`. */
export function describeFailure(err, origin, pageOrigin) {
  if (err && err.network) {
    const text = `Could not get an answer from ${origin}. Either the server is `
      + `unreachable, or it does not accept requests from this page `
      + `(${pageOrigin}): the server's CORS_ORIGIN setting has to include `
      + 'that address.';
    if (isLocalOrigin(pageOrigin) && !isLocalOrigin(origin)) {
      return `${text} To test a local build against it, run `
        + `\`pixi run node --use-system-ca scripts/asterism_dev_proxy.mjs\`, `
        + 'open the dashboard at http://localhost:8020 and use that address '
        + 'as the server.';
    }
    return text;
  }
  const status = err && err.status;
  if (status === 401) return err.message || 'The server did not accept those credentials.';
  if (status === 403) return err.message || 'This account is not allowed to do that.';
  if (status === 413) return err.message || 'The observation is too large for the server to send as one ZIP.';
  if (status === 429) return 'Too many attempts. The server limits how often it may be asked; wait a few minutes, then try again.';
  if (status === 503) return err.message || `${origin} is temporarily unavailable.`;
  return (err && err.message) || 'Something went wrong talking to the Asterism server.';
}

async function readJson(response) {
  try {
    return await response.json();
  } catch (err) {
    return null;
  }
}

function serverMessage(body) {
  if (!body) return null;
  const error = body.error ?? body.message;
  if (typeof error === 'string') return error;
  if (error && typeof error.message === 'string') return error.message;
  return null;
}

async function send(fetchFn, url, init = {}) {
  try {
    return await fetchFn(url, { ...init, credentials: 'omit', cache: 'no-store' });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new AsterismError('The download was stopped.', { aborted: true });
    throw new AsterismError(String((err && err.message) || err), { network: true });
  }
}

async function failure(response) {
  const body = await readJson(response);
  return new AsterismError(
    serverMessage(body) || `The server answered HTTP ${response.status}.`,
    { status: response.status },
  );
}

async function parseData(response) {
  const body = await readJson(response);
  if (!response.ok || (body && body.success === false)) {
    throw new AsterismError(
      serverMessage(body) || `The server answered HTTP ${response.status}.`,
      { status: response.status },
    );
  }
  if (!body || typeof body !== 'object') {
    throw new AsterismError('The server’s answer was not the JSON Asterism sends. '
      + 'Is this the address of an Asterism server?', { status: response.status });
  }
  return body.data;
}

/**
 * Send one request; resolve to the parsed `data` of a successful answer.
 *
 * Rejects with an AsterismError: `network` for a fetch that never got an
 * answer the page may read (unreachable, or refused by CORS), `status` for
 * an HTTP error, with the server's error text when it gave one.
 */
export async function requestJson(fetchFn, url, init = {}) {
  return parseData(await send(fetchFn, url, init));
}

/**
 * Read a successful response's body into a Blob, reporting bytes received.
 *
 * The body is gathered in batches of Blobs rather than one growing buffer,
 * so a large observation does not have to fit in the page's memory twice.
 */
export async function bodyToBlob(response, onProgress = () => {}) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const blob = await response.blob();
    onProgress(blob.size);
    return blob;
  }
  const reader = response.body.getReader();
  const batches = [];
  let pending = [];
  let pendingBytes = 0;
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending.push(value);
    pendingBytes += value.byteLength;
    received += value.byteLength;
    if (pendingBytes >= BLOB_BATCH_BYTES) {
      batches.push(new Blob(pending));
      pending = [];
      pendingBytes = 0;
    }
    onProgress(received);
  }
  batches.push(new Blob(pending));
  return new Blob(batches);
}

/**
 * A signed-in connection to one Asterism server.
 *
 * `auth` is {kind: 'session', accessToken, refreshToken} or
 * {kind: 'key', header}. A session's access token lasts two hours; a 401 on
 * it is answered by one refresh and one retry.
 */
export function makeClient({ fetchFn, origin, auth }) {
  let state = { ...auth };

  function authorization() {
    return state.kind === 'key' ? state.header : `Bearer ${state.accessToken}`;
  }

  async function refresh() {
    const data = await requestJson(fetchFn, `${origin}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: state.refreshToken }),
    });
    state = { ...state, accessToken: data.accessToken || data.token, refreshToken: data.refreshToken };
  }

  async function authed(url, init = {}) {
    const attempt = () => send(fetchFn, url, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: authorization() },
    });
    let response = await attempt();
    if (response.status === 401 && state.kind === 'session' && state.refreshToken) {
      await refresh();
      response = await attempt();
    }
    return response;
  }

  const get = async (url) => parseData(await authed(url));

  async function download(url, { method = 'GET', json, onProgress, signal } = {}) {
    const init = { method };
    if (signal) init.signal = signal;
    if (json !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(json);
    }
    const response = await authed(url, init);
    if (!response.ok) throw await failure(response);
    return bodyToBlob(response, onProgress);
  }

  return {
    origin,
    me: () => get(`${origin}/api/v1/users/me`),
    observations: (userId, page, limit = PAGE_SIZE) => get(observationsUrl(origin, userId, page, limit)),
    files: (observationId, page, limit) => get(
      `${origin}/api/v1/user-files/observation/${encodeURIComponent(observationId)}`
      + `?page=${page}&limit=${limit}`,
    ),
    // The observation's frames and star files as one ZIP.
    observationZip: (observationId, onProgress, signal) => download(
      `${origin}/api/v1/observations/${encodeURIComponent(observationId)}/download.zip?format=raw`,
      { onProgress, signal },
    ),
    // Just these files (UserFile ids) as one ZIP. The trailing slash is
    // needed: production's nginx answers the bare path with a 301 to the
    // slashed one, as an absolute URL, and a browser following that turns
    // the POST into a GET and (from any other origin) fails CORS on the hop.
    filesZip: (fileIds, onProgress, signal) => download(
      `${origin}/api/v1/user-files/download/`,
      { method: 'POST', json: { fileIds, format: 'zip' }, onProgress, signal },
    ),
    forget() {
      state = { kind: 'none' };
    },
  };
}

/** Sign in with email and password; resolve to {client, user}. */
export async function signInWithPassword(fetchFn, origin, email, password) {
  const data = await requestJson(fetchFn, `${origin}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const accessToken = data && (data.accessToken || data.token);
  if (!accessToken || !data.user) {
    throw new AsterismError('The server’s sign-in answer had no session in it.');
  }
  const client = makeClient({
    fetchFn,
    origin,
    auth: { kind: 'session', accessToken, refreshToken: data.refreshToken },
  });
  // The login answer's user is a summary; the profile (with the AAVSO
  // observer code) is /users/me.
  let user = data.user;
  try {
    user = { ...data.user, ...(await client.me()) };
  } catch (err) {
    // The summary is enough to list observations; the observer code then
    // comes from the form.
  }
  return { client, user };
}

/** Sign in with an API key; resolve to {client, user}. */
export async function signInWithKey(fetchFn, origin, header) {
  const client = makeClient({ fetchFn, origin, auth: { kind: 'key', header } });
  const user = await client.me();
  if (!user || !(user._id || user.id)) {
    throw new AsterismError('The server did not say who this API key belongs to.');
  }
  return { client, user };
}

/** Who is signed in, for the kernel and the panel: never a credential. */
export function userSummary(user) {
  const name = user.name
    || [user.first_name, user.last_name].filter(Boolean).join(' ')
    || user.username || user.email || '';
  const code = typeof user.aavso_observer_code === 'string' ? user.aavso_observer_code.trim() : '';
  return {
    id: String(user._id ?? user.id ?? ''),
    name,
    username: user.username || '',
    email: user.email || '',
    observerCode: code.toUpperCase(),
  };
}

/** What one observation holds, from its user-files listing. */
export function inspectionFrom(data) {
  const counts = (data && data.file_type_counts) || {};
  const bytes = (data && data.file_type_bytes) || {};
  const limits = (data && data.zip_limits) || {};
  return {
    images: Number(counts.raw) || 0,
    starFiles: Number(counts.starlist) || 0,
    imageBytes: Number(bytes.raw) || 0,
    starBytes: Number(bytes.starlist) || 0,
    maxZipFiles: finite(limits.max_files),
    maxZipBytes: finite(limits.max_bytes),
  };
}

/**
 * Which of the two ways on are open for these inspected observations.
 *
 * `rows` is [{name, inspection}]. Returns {stars: {ok, reason}, images:
 * {ok, reason}}: Asterism's star files need every observation to have some;
 * downloading needs every observation to have frames, within the server's
 * ZIP limits.
 */
export function planChoices(rows) {
  const noStars = rows.filter((r) => r.inspection.starFiles === 0).map((r) => r.name);
  const noImages = rows.filter((r) => r.inspection.images === 0).map((r) => r.name);
  const tooBig = rows.filter((r) => {
    const i = r.inspection;
    return (i.maxZipFiles !== null && i.images + i.starFiles > i.maxZipFiles)
      || (i.maxZipBytes !== null && i.imageBytes + i.starBytes > i.maxZipBytes);
  }).map((r) => r.name);
  return {
    stars: noStars.length === 0
      ? { ok: true, reason: '' }
      : { ok: false, reason: `No Asterism star files for ${noStars.join(', ')}.` },
    images: noImages.length > 0
      ? { ok: false, reason: `No images for ${noImages.join(', ')}.` }
      : tooBig.length > 0
        ? { ok: false, reason: `Too large for the server's ZIP download: ${tooBig.join(', ')}.` }
        : { ok: true, reason: '' },
  };
}

/** The UserFile ids of an observation's star files, every page of them. */
export async function starFileIds(client, observationId) {
  const ids = [];
  for (let page = 1; ; page += 1) {
    const data = await client.files(observationId, page, FILES_PAGE);
    const files = Array.isArray(data && data.files) ? data.files : [];
    for (const f of files) {
      if (f.file_type === 'starlist' && f._id) ids.push(String(f._id));
    }
    const pages = Number(data && data.pagination && data.pagination.totalPages) || page;
    if (files.length < FILES_PAGE || page >= pages) break;
  }
  return ids;
}

// -- ZIP reading ---------------------------------------------------------
//
// Enough of the format for what Asterism sends: stored (method 0) and
// deflated (method 8) entries, ZIP64 sizes and offsets, data descriptors
// (the sizes come from the central directory, so a streamed ZIP whose local
// headers say 0 reads the same). Entries are Blob slices of the download,
// so a stored entry is never copied.

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const EOCD64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

async function view(blob, start, end) {
  return new DataView(await blob.slice(start, end).arrayBuffer());
}

function u64(dv, offset) {
  const value = dv.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('ZIP entry too large');
  return Number(value);
}

/** The entries of a ZIP held in a Blob: [{name, method, size, compressedSize, offset}]. */
export async function readZip(blob) {
  const tailLength = Math.min(blob.size, 22 + 0xffff);
  const tailStart = blob.size - tailLength;
  const tail = await view(blob, tailStart, blob.size);
  let at = -1;
  for (let i = tailLength - 22; i >= 0; i -= 1) {
    if (tail.getUint32(i, true) === EOCD) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new Error('The download is not a ZIP file.');
  let count = tail.getUint16(at + 10, true);
  let cdSize = tail.getUint32(at + 12, true);
  let cdOffset = tail.getUint32(at + 16, true);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locator = at - 20;
    if (locator < 0 || tail.getUint32(locator, true) !== EOCD64_LOCATOR) {
      throw new Error('The ZIP64 end record is missing.');
    }
    const eocd64At = u64(tail, locator + 8);
    const eocd64 = await view(blob, eocd64At, eocd64At + 56);
    if (eocd64.getUint32(0, true) !== EOCD64) throw new Error('The ZIP64 end record is damaged.');
    count = u64(eocd64, 32);
    cdSize = u64(eocd64, 40);
    cdOffset = u64(eocd64, 48);
  }
  const cd = await view(blob, cdOffset, cdOffset + cdSize);
  const decoder = new TextDecoder();
  const entries = [];
  let p = 0;
  for (let n = 0; n < count; n += 1) {
    if (cd.getUint32(p, true) !== CENTRAL) throw new Error('The ZIP directory is damaged.');
    const method = cd.getUint16(p + 10, true);
    let compressedSize = cd.getUint32(p + 20, true);
    let size = cd.getUint32(p + 24, true);
    const nameLength = cd.getUint16(p + 28, true);
    const extraLength = cd.getUint16(p + 30, true);
    const commentLength = cd.getUint16(p + 32, true);
    let offset = cd.getUint32(p + 42, true);
    const name = decoder.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLength));
    // ZIP64 extra field: only the values the fixed fields left at 0xffffffff
    // are present, in this order.
    let e = p + 46 + nameLength;
    const extraEnd = e + extraLength;
    while (e + 4 <= extraEnd) {
      const id = cd.getUint16(e, true);
      const length = cd.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = u64(cd, q); q += 8; }
        if (compressedSize === 0xffffffff) { compressedSize = u64(cd, q); q += 8; }
        if (offset === 0xffffffff) { offset = u64(cd, q); q += 8; }
      }
      e += 4 + length;
    }
    if (!name.endsWith('/')) entries.push({ name, method, size, compressedSize, offset });
    p = extraEnd + commentLength;
  }
  return entries;
}

/** One entry's contents, as a Blob (a slice of `blob` when stored). */
export async function zipEntryBlob(blob, entry) {
  const local = await view(blob, entry.offset, entry.offset + 30);
  if (local.getUint32(0, true) !== LOCAL) throw new Error(`${entry.name}: damaged ZIP entry`);
  const start = entry.offset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
  const raw = blob.slice(start, start + entry.compressedSize);
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(stream).blob();
  }
  throw new Error(`${entry.name}: unsupported ZIP compression (method ${entry.method})`);
}

function baseName(path) {
  const parts = String(path).split(/[\\/]/);
  return parts[parts.length - 1];
}

/** A frame bandaid can take, possibly fpacked: .fits/.fit/.fts[.fz]. */
export function isFrameName(path) {
  const name = baseName(path);
  return !name.startsWith('._') && /^.+\.(fits|fit|fts)(\.fz)?$/i.test(name);
}

/** An Asterism star file: *.star. */
export function isStarName(path) {
  const name = baseName(path);
  return !name.startsWith('._') && /^.+\.star$/i.test(name);
}

/** A run (results folder) name from an observation name. */
export function runFolder(name) {
  const clean = String(name).replace(/[\\/:*?"<>|]+/g, '-').trim();
  return clean || 'asterism';
}

// -- the panel -------------------------------------------------------------

function readInstance(storage) {
  try {
    return (storage && storage.getItem(INSTANCE_KEY)) || '';
  } catch (err) {
    return '';
  }
}

function writeInstance(storage, origin) {
  try {
    if (storage) storage.setItem(INSTANCE_KEY, origin);
  } catch (err) {
    // Private mode or storage disabled: the default is used next time.
  }
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) node.appendChild(child);
  return node;
}

function formatDate(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function render({ model, el: root }) {
  root.innerHTML = '';
  const active = asterismRequested(globalThis.location && globalThis.location.search);
  if (model.get('active') !== active) {
    model.set('active', active);
    model.save_changes();
  }
  if (!active) return undefined;

  const fetchFn = (url, init) => globalThis.fetch(url, init);
  const pageOrigin = globalThis.location ? globalThis.location.origin : '';
  const storage = globalThis.localStorage;

  let client = null;
  let user = null;
  let observations = [];
  let page = 0;
  let pages = 0;
  let busy = false;
  let plan = null; // [{obs, inspection}] once checked, for the current selection
  const chosen = new Map();
  // Display filters over the loaded observations (they do not change paging).
  const range = defaultDateRange();
  let from = range.from;
  let to = range.to;
  const uncheckedObs = new Set(); // observatory ids the user has turned off
  let runController = null; // the AbortController of the download now running
  let lastFailed = []; // rows that failed their last run, for "Retry failed"

  // -- sign-in form ------------------------------------------------------
  const panel = el('section', { class: 'bp-asterism', id: 'bp-asterism-panel', 'aria-label': 'Asterism' });
  // Closing only folds the panel away: a signed-in session, the picks and a
  // running download carry on, and "Use Asterism" brings them back.
  const close = el('button', { type: 'button', class: 'bp-btn secondary', text: 'Close' });
  panel.appendChild(el('div', { class: 'bp-asterism-head' }, [el('h3', { text: 'Asterism' }), close]));

  const form = el('form', { class: 'bp-asterism-form', autocomplete: 'on' });
  const instance = el('input', {
    type: 'text', id: 'bp-asterism-instance', name: 'asterism-server',
    value: readInstance(storage) || DEFAULT_INSTANCE, spellcheck: false,
  });
  const modePassword = el('input', { type: 'radio', name: 'bp-asterism-mode', value: 'password', checked: true });
  const modeKey = el('input', { type: 'radio', name: 'bp-asterism-mode', value: 'key' });
  const email = el('input', { type: 'email', id: 'bp-asterism-email', name: 'email', autocomplete: 'username' });
  const password = el('input', { type: 'password', id: 'bp-asterism-password', name: 'password', autocomplete: 'current-password' });
  const apiKey = el('input', { type: 'password', id: 'bp-asterism-key', name: 'api-key', autocomplete: 'off', spellcheck: false, placeholder: 'nska_…:nsk_live_…' });
  const connect = el('button', { type: 'submit', class: 'bp-btn primary', text: 'Sign in' });

  const row = (label, input) => el('div', { class: 'bp-asterism-row' }, [
    el('label', { htmlFor: input.id, text: label }), input,
  ]);
  const passwordRows = el('div', {}, [row('Email', email), row('Password', password)]);
  const keyRows = el('div', {}, [row('API key', apiKey)]);
  keyRows.hidden = true;

  form.appendChild(row('Server', instance));
  form.appendChild(el('p', {
    class: 'bp-asterism-note',
    text: 'Your password or API key is sent only to this server, and is not saved.',
  }));
  form.appendChild(el('fieldset', { class: 'bp-asterism-mode' }, [
    el('legend', { text: 'Sign in with' }),
    el('label', {}, [modePassword, document.createTextNode(' Email and password')]),
    el('label', {}, [modeKey, document.createTextNode(' API key')]),
  ]));
  form.appendChild(passwordRows);
  form.appendChild(keyRows);
  form.appendChild(el('div', { class: 'bp-asterism-actions' }, [connect]));

  const status = el('p', { class: 'bp-asterism-status', role: 'status' });

  // Served by the local test server? Then default the server field to it
  // (it forwards to the real Asterism server), unless the user has already
  // typed in the field.
  let instanceTyped = false;
  instance.addEventListener('input', () => { instanceTyped = true; });
  localApiOrigin(fetchFn, pageOrigin).then((local) => {
    if (!local || instanceTyped || client || instance.value === local) return;
    instance.value = local;
    say(`Using the local test server at ${local}, which passes sign-in and `
      + 'observations on to the real Asterism server.');
  });

  // -- signed-in view ------------------------------------------------------
  const who = el('p', { class: 'bp-asterism-who' });
  const signOut = el('button', { type: 'button', class: 'bp-btn secondary', text: 'Sign out' });

  // -- the list's filters: refresh, Created range, observatory checkboxes --
  const refresh = el('button', { type: 'button', class: 'bp-btn secondary', text: 'Refresh' });
  const fromInput = el('input', { type: 'date', id: 'bp-asterism-from', name: 'asterism-from', value: from });
  const toInput = el('input', { type: 'date', id: 'bp-asterism-to', name: 'asterism-to', value: to });
  const obsList = el('div', { class: 'bp-asterism-obs' });
  const obsAll = el('button', { type: 'button', class: 'bp-btn secondary bp-asterism-obs-btn', text: 'All' });
  const obsClear = el('button', { type: 'button', class: 'bp-btn secondary bp-asterism-obs-btn', text: 'Clear all' });
  const obsFieldset = el('fieldset', { class: 'bp-asterism-obsset' }, [
    el('legend', { text: 'Observatories' }),
    el('div', { class: 'bp-asterism-obs-actions' }, [obsAll, obsClear]),
    obsList,
  ]);
  obsFieldset.hidden = true;
  const filterBar = el('div', { class: 'bp-asterism-bar bp-asterism-filters' }, [
    refresh,
    el('label', { class: 'bp-asterism-daterange', htmlFor: 'bp-asterism-from' }, [
      document.createTextNode('Created from '), fromInput,
    ]),
    el('label', { class: 'bp-asterism-daterange', htmlFor: 'bp-asterism-to' }, [
      document.createTextNode('to '), toInput,
    ]),
  ]);

  const selectAll = el('button', { type: 'button', class: 'bp-btn secondary', text: 'Select all shown' });
  const clearAll = el('button', { type: 'button', class: 'bp-btn secondary', text: 'Clear selection' });
  const count = el('span', { class: 'bp-asterism-count' });
  const siteLine = el('p', { class: 'bp-asterism-site' });
  const tbody = el('tbody');
  const table = el('table', { class: 'bp-asterism-table' }, [
    el('thead', {}, [el('tr', {}, [
      'Use', 'Observation', 'Target', 'Status', 'Observatory', 'Created', 'Files',
    ].map((h) => el('th', { scope: 'col', text: h })))]),
    tbody,
  ]);
  const more = el('button', { type: 'button', class: 'bp-btn secondary', text: 'Show older observations' });
  const empty = el('p', { class: 'bp-asterism-note', text: 'You have not created any observations on this server.' });
  const check = el('button', { type: 'button', class: 'bp-btn primary', text: 'Next: check what they contain' });

  // -- the plan: what the picked observations hold, and which way on ------
  const planBody = el('tbody');
  const planTable = el('table', { class: 'bp-asterism-table' }, [
    el('thead', {}, [el('tr', {}, ['Observation', 'Images', 'Star files', 'Total']
      .map((h) => el('th', { scope: 'col', text: h })))]),
    planBody,
  ]);
  const useStars = el('input', { type: 'radio', name: 'bp-asterism-way', value: 'stars' });
  const useImages = el('input', { type: 'radio', name: 'bp-asterism-way', value: 'images' });
  const starsWhy = el('span', { class: 'bp-asterism-note' });
  const imagesWhy = el('span', { class: 'bp-asterism-note' });
  const start = el('button', { type: 'button', class: 'bp-btn primary', text: 'Start' });
  // Shown only while a download runs; stays enabled so it can stop one.
  const abort = el('button', { type: 'button', class: 'bp-btn secondary bp-asterism-abort', text: 'Abort download' });
  abort.hidden = true;
  // Shown only after a run left observations that failed all 3 attempts.
  const retry = el('button', { type: 'button', class: 'bp-btn primary', text: 'Retry failed' });
  retry.hidden = true;
  const planBox = el('div', { class: 'bp-asterism-plan' }, [
    el('div', { class: 'bp-asterism-scroll' }, [planTable]),
    el('fieldset', { class: 'bp-asterism-way' }, [
      el('legend', { text: 'Star files' }),
      el('label', {}, [useStars, document.createTextNode(
        ' Use Asterism’s star files — no photometry here. Asterism makes them '
        + 'with its own photometry service and marks them provisional.',
      )]),
      starsWhy,
      el('label', {}, [useImages, document.createTextNode(
        ' Download the images and make the star files here, with bandaid in '
        + 'this browser. Uses the observer code and site in the form below.',
      )]),
      imagesWhy,
    ]),
    el('div', { class: 'bp-asterism-actions' }, [start, abort, retry]),
  ]);
  planBox.hidden = true;

  const signedIn = el('div', { class: 'bp-asterism-signed-in' }, [
    el('div', { class: 'bp-asterism-bar' }, [who, signOut]),
    el('p', { class: 'bp-asterism-note', text: 'Your observations, newest first. Pick the ones to use; they must all be from one site.' }),
    filterBar,
    obsFieldset,
    el('div', { class: 'bp-asterism-bar' }, [selectAll, clearAll, count]),
    el('div', { class: 'bp-asterism-scroll' }, [table]),
    empty,
    more,
    siteLine,
    el('div', { class: 'bp-asterism-actions' }, [check]),
    planBox,
  ]);
  signedIn.hidden = true;

  panel.appendChild(form);
  panel.appendChild(signedIn);
  panel.appendChild(status);
  panel.hidden = true;

  const launch = el('button', {
    type: 'button', class: 'bp-btn primary bp-asterism-launch', text: 'Use Asterism',
    'aria-controls': 'bp-asterism-panel', 'aria-expanded': 'false',
  });
  function open(show) {
    panel.hidden = !show;
    launch.hidden = show;
    launch.setAttribute('aria-expanded', String(show));
    if (show) (signedIn.hidden ? email : signOut).focus();
    else launch.focus();
  }
  launch.addEventListener('click', () => open(true));
  close.addEventListener('click', () => open(false));

  root.appendChild(launch);
  root.appendChild(panel);

  function say(text, isError = false) {
    status.textContent = text;
    status.classList.toggle('error', isError);
  }

  function setBusy(value) {
    busy = value;
    for (const control of [connect, more, check, start, selectAll, clearAll, signOut,
      refresh, fromInput, toInput, obsAll, obsClear,
      instance, email, password, apiKey, modePassword, modeKey, useStars, useImages]) {
      control.disabled = value;
    }
    for (const box of tbody.querySelectorAll('input')) box.disabled = value;
    for (const box of obsList.querySelectorAll('input')) box.disabled = value;
    if (!value) paintPlanChoices();
  }

  function selection() {
    return observations.filter((o) => chosen.has(o.id));
  }

  // The observatory ids currently ticked (every one minus those turned off).
  function selectedObservatories() {
    return new Set(observatoriesOf(observations).map((o) => o.id).filter((id) => !uncheckedObs.has(id)));
  }

  // The observations the filters let through, in the loaded order.
  function visible() {
    return filterObservations(observations, { from, to, observatories: selectedObservatories() });
  }

  // Site and observer code for the form: pushed whenever the selection
  // changes, so the form always shows the site of what is picked.
  function pushSelection() {
    const picked = selection();
    const site = commonSite(picked);
    model.set('selected', picked);
    model.set('site', site.site && !site.error ? {
      observatory: site.site.name,
      latitude: site.site.latitude,
      longitude: site.site.longitude,
      elevation: site.site.elevation,
    } : {});
    model.save_changes();
    const n = picked.length;
    const shown = new Set(visible().map((o) => o.id));
    const hidden = picked.filter((o) => !shown.has(o.id)).length;
    count.textContent = n === 0 ? 'None selected'
      : hidden ? `${n} selected (${hidden} hidden by the filter)` : `${n} selected`;
    siteLine.classList.toggle('error', Boolean(site.error));
    if (site.error) {
      siteLine.textContent = site.error;
    } else if (site.site) {
      const s = site.site;
      const where = [s.latitude, s.longitude, s.elevation].every((v) => v !== null)
        ? ` (latitude ${s.latitude}°, longitude ${s.longitude}°, elevation ${s.elevation} m)`
        : ' (Asterism did not send its location; fill in the site in the form below)';
      siteLine.textContent = `Site: ${s.name || 'observatory'}${where}. `
        + 'Filled in below; change it there to override.';
    } else {
      siteLine.textContent = '';
    }
    check.disabled = busy || n === 0 || Boolean(site.error);
    // A different selection makes any plan stale.
    plan = null;
    planBox.hidden = true;
    retry.hidden = true;
  }

  function paintRows() {
    tbody.innerHTML = '';
    const vis = visible();
    for (const obs of vis) {
      const box = el('input', { type: 'checkbox', checked: chosen.has(obs.id), disabled: busy });
      box.setAttribute('aria-label', `Use ${obs.name}`);
      box.addEventListener('change', () => {
        if (box.checked) chosen.set(obs.id, true);
        else chosen.delete(obs.id);
        pushSelection();
      });
      const files = obs.files === null ? '' : String(obs.files);
      const size = formatBytes(obs.bytes);
      tbody.appendChild(el('tr', {}, [
        el('td', {}, [box]),
        el('td', { text: obs.name, title: obs.project ? `Project: ${obs.project}` : '' }),
        el('td', { class: 'bp-asterism-targets', text: obs.targets.join(', ') }),
        el('td', { text: obs.status.replace(/_/g, ' ') }),
        el('td', { text: obs.observatory }),
        el('td', { text: formatDate(obs.created_at) }),
        el('td', { text: size ? `${files} (${size})` : files }),
      ]));
    }
    if (observations.length === 0) {
      empty.textContent = 'You have not created any observations on this server.';
    } else if (vis.length === 0) {
      empty.textContent = 'No observations match the Created range and observatory filters.';
    }
    empty.hidden = observations.length > 0 && vis.length > 0;
    table.hidden = vis.length === 0;
    more.hidden = page >= pages;
    selectAll.disabled = busy || vis.length === 0;
  }

  function paintObservatories() {
    const list = observatoriesOf(observations);
    obsList.innerHTML = '';
    for (const { id, name } of list) {
      const box = el('input', { type: 'checkbox', checked: !uncheckedObs.has(id), disabled: busy });
      box.setAttribute('aria-label', `Show observations from ${name}`);
      box.addEventListener('change', () => {
        if (box.checked) uncheckedObs.delete(id);
        else uncheckedObs.add(id);
        paintRows();
        pushSelection();
      });
      obsList.appendChild(el('label', { class: 'bp-asterism-obs-item' }, [box, document.createTextNode(` ${name}`)]));
    }
    obsFieldset.hidden = list.length === 0;
  }

  async function loadPage() {
    const data = await client.observations(user.id, page + 1);
    const list = Array.isArray(data && data.observations) ? data.observations : [];
    const seen = new Set(observations.map((o) => o.id));
    const fresh = list.map(summarizeObservation).filter((o) => o.id && !seen.has(o.id));
    observations = newestFirst([...observations, ...fresh]);
    const pagination = (data && data.pagination) || {};
    page = Number(pagination.page) || page + 1;
    pages = Number(pagination.pages) || page;
    paintObservatories();
    paintRows();
  }

  function showSignedIn() {
    form.hidden = true;
    signedIn.hidden = false;
    const label = user.name || user.email || user.username || 'your account';
    const code = user.observerCode
      ? ` AAVSO observer code ${user.observerCode} (filled in below; change it there to use another).`
      : ' Your Asterism profile has no AAVSO observer code; enter it in the form below.';
    who.textContent = `Signed in to ${new URL(client.origin).host} as ${label}.${code}`;
  }

  function reset() {
    if (client) client.forget();
    client = null;
    user = null;
    observations = [];
    page = 0;
    pages = 0;
    plan = null;
    chosen.clear();
    uncheckedObs.clear();
    from = range.from;
    to = range.to;
    fromInput.value = from;
    toInput.value = to;
    obsList.innerHTML = '';
    obsFieldset.hidden = true;
    tbody.innerHTML = '';
    planBox.hidden = true;
    retry.hidden = true;
    abort.hidden = true;
    lastFailed = [];
    siteLine.textContent = '';
    signedIn.hidden = true;
    form.hidden = false;
    model.set('user', {});
    model.set('observer_code', '');
    model.set('site', {});
    model.set('selected', []);
    model.save_changes();
  }

  function paintMode() {
    const byKey = modeKey.checked;
    passwordRows.hidden = byKey;
    keyRows.hidden = !byKey;
  }
  modePassword.addEventListener('change', paintMode);
  modeKey.addEventListener('change', paintMode);

  function paintPlanChoices() {
    if (!plan) return;
    const choices = planChoices(plan.map((p) => ({ name: p.obs.name, inspection: p.inspection })));
    useStars.disabled = busy || !choices.stars.ok;
    useImages.disabled = busy || !choices.images.ok;
    starsWhy.textContent = choices.stars.reason;
    imagesWhy.textContent = choices.images.reason;
    if (useStars.disabled && useStars.checked) useStars.checked = false;
    if (useImages.disabled && useImages.checked) useImages.checked = false;
    if (!useStars.checked && !useImages.checked) {
      if (choices.stars.ok) useStars.checked = true;
      else if (choices.images.ok) useImages.checked = true;
    }
    start.disabled = busy || !(useStars.checked || useImages.checked);
  }
  useStars.addEventListener('change', paintPlanChoices);
  useImages.addEventListener('change', paintPlanChoices);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (busy) return;
    const target = normalizeInstance(instance.value);
    if (target.error) {
      say(target.error, true);
      return;
    }
    const byKey = modeKey.checked;
    let key = null;
    if (byKey) {
      key = apiKeyHeader(apiKey.value);
      if (key.error) {
        say(key.error, true);
        return;
      }
    } else if (!email.value.trim() || !password.value) {
      say('Enter your Asterism email and password.', true);
      return;
    }

    setBusy(true);
    say(`Signing in to ${new URL(target.origin).host}…`);
    try {
      const result = byKey
        ? await signInWithKey(fetchFn, target.origin, key.header)
        : await signInWithPassword(fetchFn, target.origin, email.value.trim(), password.value);
      client = result.client;
      user = userSummary(result.user);
      // The secret is in the client's closure now; the fields are cleared
      // so it is not left in the page.
      password.value = '';
      apiKey.value = '';
      instance.value = target.origin;
      writeInstance(storage, target.origin);
      model.set('instance', target.origin);
      model.set('user', { id: user.id, name: user.name, username: user.username });
      model.set('observer_code', user.observerCode);
      model.save_changes();
      showSignedIn();
      say('Loading your observations…');
      await loadPage();
      pushSelection();
      say('');
    } catch (err) {
      if (!client) password.value = '';
      say(describeFailure(err, target.origin, pageOrigin), true);
    } finally {
      setBusy(false);
      if (client) pushSelection();
    }
  });

  more.addEventListener('click', async () => {
    if (busy || !client) return;
    setBusy(true);
    say('Loading older observations…');
    try {
      await loadPage();
      say('');
    } catch (err) {
      say(describeFailure(err, client.origin, pageOrigin), true);
    } finally {
      setBusy(false);
      pushSelection();
    }
  });

  selectAll.addEventListener('click', () => {
    for (const obs of visible()) chosen.set(obs.id, true);
    paintRows();
    pushSelection();
  });

  obsAll.addEventListener('click', () => {
    uncheckedObs.clear();
    paintObservatories();
    paintRows();
    pushSelection();
  });
  obsClear.addEventListener('click', () => {
    for (const { id } of observatoriesOf(observations)) uncheckedObs.add(id);
    paintObservatories();
    paintRows();
    pushSelection();
  });

  fromInput.addEventListener('change', () => {
    from = fromInput.value;
    paintRows();
    pushSelection();
  });
  toInput.addEventListener('change', () => {
    to = toInput.value;
    paintRows();
    pushSelection();
  });

  refresh.addEventListener('click', async () => {
    if (busy || !client) return;
    setBusy(true);
    say('Refreshing your observations…');
    observations = [];
    page = 0;
    pages = 0;
    try {
      await loadPage();
      say('');
    } catch (err) {
      say(describeFailure(err, client.origin, pageOrigin), true);
    } finally {
      setBusy(false);
      pushSelection();
    }
  });
  clearAll.addEventListener('click', () => {
    chosen.clear();
    paintRows();
    pushSelection();
  });
  signOut.addEventListener('click', () => {
    reset();
    say('Signed out.');
  });

  check.addEventListener('click', async () => {
    if (busy || !client) return;
    const picked = selection();
    if (picked.length === 0 || commonSite(picked).error) return;
    setBusy(true);
    try {
      const rows = [];
      for (const [i, obs] of picked.entries()) {
        say(`Checking ${obs.name} (${i + 1} of ${picked.length})…`);
        const data = await client.files(obs.id, 1, 1);
        rows.push({ obs, inspection: inspectionFrom(data) });
      }
      planBody.innerHTML = '';
      for (const { obs, inspection } of rows) {
        planBody.appendChild(el('tr', {}, [
          el('td', { text: obs.name }),
          el('td', { text: countAndSize(inspection.images, inspection.imageBytes) }),
          el('td', { text: countAndSize(inspection.starFiles, inspection.starBytes) }),
          el('td', { text: formatBytes(inspection.imageBytes + inspection.starBytes) }),
        ]));
      }
      plan = rows;
      useStars.checked = false;
      useImages.checked = false;
      retry.hidden = true;
      planBox.hidden = false;
      say('');
    } catch (err) {
      say(describeFailure(err, client.origin, pageOrigin), true);
    } finally {
      setBusy(false);
      paintPlanChoices();
    }
  });

  // Star files go to the kernel on this widget's comm; it answers
  // starlists_done or starlists_error.
  function importStarFiles(folder, names, buffers) {
    return new Promise((resolve, reject) => {
      const onMessage = (msg) => {
        if (!msg || (msg.type !== 'starlists_done' && msg.type !== 'starlists_error')) return;
        model.off('msg:custom', onMessage);
        if (msg.type === 'starlists_done') resolve(msg);
        else reject(new Error(msg.reason || 'The dashboard could not import the star files.'));
      };
      model.on('msg:custom', onMessage);
      model.send({ type: 'starlists', folder, names }, null, buffers);
    });
  }

  // Frames go to the drop zone, which runs them like a dropped folder.
  function photometer(folder, files) {
    return new Promise((resolve) => {
      const detail = { folder, files, respond: resolve, claimed: false };
      globalThis.dispatchEvent(new CustomEvent(ASTERISM_FRAMES_EVENT, { detail }));
      if (!detail.claimed) {
        resolve({ ok: false, message: 'The drop zone is not on the page; reload it and try again.' });
      }
    });
  }

  // Bring the drop zone and run progress (another widget, below the form)
  // into view, so a run the panel started is not happening off-screen.
  function showRunArea() {
    const target = document.querySelector('.bp-drop');
    if (target && target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function progress(label, total) {
    return (received) => {
      const of = total ? ` of ${formatBytes(total)}` : '';
      say(`${label}: ${formatBytes(received)}${of}…`);
    };
  }

  // The download of one observation, retried up to 3 times; a stall (no byte
  // for DOWNLOAD_STALL_MS) counts as a failure and is retried, a user abort
  // is not. `make(attemptSignal, onProgress)` starts one attempt; `report`
  // is the progress callback that writes the status line.
  function downloadWithRetry(make, label, report, signal) {
    return withRetry(
      () => downloadWithStall(make, {
        signal, onProgress: report, label: `The download of ${label}`,
      }),
      {
        attempts: 3,
        signal,
        onAttempt: (n, total) => {
          if (n > 1) say(`The download of ${label} failed; retrying (attempt ${n} of ${total})…`);
        },
      },
    );
  }

  // Each run does every row it can: a row that fails all 3 download attempts
  // is set aside and the run carries on, so one bad download does not lose the
  // rest. The failed rows come back for "Retry failed". An abort (isAbort)
  // breaks out of the whole run instead.
  async function runStars(rows, signal) {
    const failed = [];
    let imported = 0;
    for (const [i, row] of rows.entries()) {
      const { obs, inspection } = row;
      const label = `${obs.name} (${i + 1} of ${rows.length})`;
      try {
        say(`Listing the star files of ${label}…`);
        const ids = await starFileIds(client, obs.id);
        if (ids.length === 0) throw new Error(`${obs.name} has no star files to download.`);
        const zip = await downloadWithRetry(
          (sig, onProgress) => client.filesZip(ids, onProgress, sig),
          label, progress(`Downloading star files of ${label}`, inspection.starBytes), signal,
        );
        say(`Unpacking ${label}…`);
        const entries = (await readZip(zip)).filter((e) => isStarName(e.name));
        const names = entries.map((e) => baseName(e.name));
        const buffers = [];
        for (const entry of entries) buffers.push(await (await zipEntryBlob(zip, entry)).arrayBuffer());
        const reply = await importStarFiles(runFolder(obs.name), names, buffers);
        imported += reply.count;
      } catch (err) {
        if (isAbort(err)) throw err;
        failed.push({ ...row, error: err });
      }
    }
    if (failed.length === 0) {
      say(`Imported ${imported} star file${imported === 1 ? '' : 's'} from Asterism. Download them below.`);
    }
    return failed;
  }

  async function runImages(rows, signal) {
    const failed = [];
    for (const [i, row] of rows.entries()) {
      const { obs, inspection } = row;
      const label = `${obs.name} (${i + 1} of ${rows.length})`;
      try {
        const zip = await downloadWithRetry(
          (sig, onProgress) => client.observationZip(obs.id, onProgress, sig),
          label, progress(`Downloading ${label}`, inspection.imageBytes + inspection.starBytes), signal,
        );
        say(`Unpacking ${label}…`);
        const frames = (await readZip(zip)).filter((e) => isFrameName(e.name));
        if (frames.length === 0) throw new Error(`The download of ${obs.name} had no frames in it.`);
        const files = [];
        for (const entry of frames) {
          files.push(new File([await zipEntryBlob(zip, entry)], baseName(entry.name)));
        }
        const bytes = files.reduce((sum, f) => sum + f.size, 0);
        // The frames live only in this page: they are never saved to the
        // user's disk, so say so, and say where the run's progress is.
        say(`Downloaded ${files.length} frame${files.length === 1 ? '' : 's'} of ${label} `
          + `(${formatBytes(bytes)}) into this page; they are not saved to your computer. `
          + 'Photometering them now: progress is in the run panel below.');
        showRunArea();
        const result = await photometer(runFolder(obs.name), files);
        if (!result.ok) throw new Error(result.message || `The run for ${obs.name} did not finish.`);
      } catch (err) {
        if (isAbort(err)) throw err;
        failed.push({ ...row, error: err });
      }
    }
    if (failed.length === 0) {
      say(`Done: ${rows.length} observation${rows.length === 1 ? '' : 's'} photometered. `
        + 'The images were used here and not kept; download the star files with '
        + '“Download starlists” below.');
      showRunArea();
    }
    return failed;
  }

  // Run the chosen way over `rows`, with the Abort button live throughout and
  // the Retry button offered afterwards for anything that failed.
  async function doRun(rows) {
    if (busy || !client || !rows || rows.length === 0) return;
    const way = useStars.checked ? 'stars' : useImages.checked ? 'images' : null;
    if (!way) return;
    runController = new AbortController();
    retry.hidden = true;
    abort.hidden = false;
    setBusy(true);
    let failed = [];
    let stopped = false;
    try {
      failed = way === 'stars'
        ? await runStars(rows, runController.signal)
        : await runImages(rows, runController.signal);
    } catch (err) {
      if (isAbort(err)) stopped = true;
      else say(err instanceof AsterismError ? describeFailure(err, client.origin, pageOrigin) : String(err.message || err), true);
    } finally {
      abort.hidden = true;
      runController = null;
      setBusy(false);
    }
    if (stopped) {
      say('Download stopped. Click “Start” to begin again.');
      return;
    }
    if (failed.length > 0) {
      lastFailed = failed;
      retry.hidden = false;
      const done = rows.length - failed.length;
      const reasons = failed.map((r) => {
        const why = r.error instanceof AsterismError
          ? describeFailure(r.error, client.origin, pageOrigin)
          : String((r.error && r.error.message) || r.error);
        return `${r.obs.name} — ${why}`;
      }).join('; ');
      say(`${done} of ${rows.length} finished. ${failed.length} failed: ${reasons}. `
        + 'Click “Retry failed” to try again.', true);
    }
  }

  start.addEventListener('click', () => { if (plan) doRun(plan); });
  retry.addEventListener('click', () => { doRun(lastFailed); });
  abort.addEventListener('click', () => { if (runController) runController.abort(); });

  return () => {
    if (client) client.forget();
  };
}

export default { render };
