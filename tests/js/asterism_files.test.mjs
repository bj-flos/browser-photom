// Asterism mode past sign-in: the site check, what an observation holds,
// the two ways on, and reading the ZIPs Asterism sends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import {
  ASTERISM_FRAMES_EVENT,
  commonSite,
  siteOf,
  summarizeObservation,
  inspectionFrom,
  planChoices,
  readZip,
  zipEntryBlob,
  isFrameName,
  isStarName,
  runFolder,
  makeClient,
  starFileIds,
  bodyToBlob,
} from '../../content/asterism.js';
import { ASTERISM_FRAMES_EVENT as DROPZONE_EVENT } from '../../content/dropzone.js';

const ORIGIN = 'https://asterism.example';

// -- a small ZIP writer, as Asterism's archiver writes them ----------------

/**
 * Build a ZIP. `streamed` mimics archiver's streaming output: local headers
 * carry zero sizes (flag bit 3) and the sizes follow each entry in a data
 * descriptor, so only the central directory has them.
 */
function makeZip(files, { method = 0, streamed = false } = {}) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBytes = enc.encode(name);
    const raw = typeof data === 'string' ? enc.encode(data) : data;
    const body = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, streamed ? 8 : 0, true);
    local.setUint16(8, method, true);
    local.setUint32(18, streamed ? 0 : body.length, true);
    local.setUint32(22, streamed ? 0 : raw.length, true);
    local.setUint16(26, nameBytes.length, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, body);
    let size = 30 + nameBytes.length + body.length;
    if (streamed) {
      const dd = new DataView(new ArrayBuffer(16));
      dd.setUint32(0, 0x08074b50, true);
      dd.setUint32(8, body.length, true);
      dd.setUint32(12, raw.length, true);
      parts.push(new Uint8Array(dd.buffer));
      size += 16;
    }
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, streamed ? 8 : 0, true);
    cd.setUint16(10, method, true);
    cd.setUint32(20, body.length, true);
    cd.setUint32(24, raw.length, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), nameBytes);
    offset += size;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)]);
}

async function text(blob) {
  return new TextDecoder().decode(await blob.arrayBuffer());
}

// -- sites -------------------------------------------------------------------

const SEESTAR = {
  _id: 'o1', name: 'MN-Seestar', location: { latitude: 44.97, longitude: -93.26, altitude_meters: 260 },
};
const DOME = { _id: 'o2', name: 'Dome', location: { latitude: 32.1, longitude: -110.9, altitude_meters: 2100 } };

function obs(id, observatory) {
  return summarizeObservation({ _id: id, name: `Obs ${id}`, assigned_to: observatory });
}

test('the frames event name is the one the drop zone listens for', () => {
  assert.equal(ASTERISM_FRAMES_EVENT, DROPZONE_EVENT);
});

test('an observatory gives its location as the site', () => {
  assert.deepEqual(siteOf(SEESTAR), {
    id: 'o1', name: 'MN-Seestar', latitude: 44.97, longitude: -93.26, elevation: 260,
  });
  assert.equal(siteOf(null), null);
  assert.equal(siteOf({ _id: 'o3' }).latitude, null);
});

test('observations from one observatory share its site', () => {
  const result = commonSite([obs('a', SEESTAR), obs('b', SEESTAR)]);
  assert.equal(result.error, undefined);
  assert.equal(result.site.elevation, 260);
});

test('observations from two observatories are refused', () => {
  const result = commonSite([obs('a', SEESTAR), obs('b', DOME)]);
  assert.match(result.error, /2 different sites/);
  assert.match(result.error, /MN-Seestar/);
  assert.match(result.error, /Dome/);
});

test('an observation without an observatory has no known site', () => {
  const result = commonSite([obs('a', SEESTAR), obs('b', null)]);
  assert.match(result.error, /Obs b has no observatory/);
});

test('no selection, no site and no error', () => {
  assert.deepEqual(commonSite([]), { site: null });
});

// -- what an observation holds, and which way on ------------------------------

test('an observation file listing is reduced to counts, bytes and limits', () => {
  const inspection = inspectionFrom({
    file_type_counts: { raw: 40, starlist: 38, calibrated: 40 },
    file_type_bytes: { raw: 4e9, starlist: 2e6 },
    zip_limits: { max_files: 500, max_bytes: 20e9 },
  });
  assert.deepEqual(inspection, {
    images: 40, starFiles: 38, imageBytes: 4e9, starBytes: 2e6, maxZipFiles: 500, maxZipBytes: 20e9,
  });
  assert.equal(inspectionFrom({}).images, 0);
});

const both = { images: 10, starFiles: 10, imageBytes: 100, starBytes: 1, maxZipFiles: 500, maxZipBytes: 1000 };

test('with images and star files both ways are open', () => {
  const choices = planChoices([{ name: 'A', inspection: both }]);
  assert.deepEqual(choices, { stars: { ok: true, reason: '' }, images: { ok: true, reason: '' } });
});

test('images only: Asterism star files are not offered', () => {
  const choices = planChoices([
    { name: 'A', inspection: both },
    { name: 'B', inspection: { ...both, starFiles: 0 } },
  ]);
  assert.equal(choices.stars.ok, false);
  assert.match(choices.stars.reason, /for B\./);
  assert.equal(choices.images.ok, true);
});

test('no images: downloading is not offered', () => {
  const choices = planChoices([{ name: 'A', inspection: { ...both, images: 0 } }]);
  assert.equal(choices.images.ok, false);
  assert.match(choices.images.reason, /No images for A/);
});

test('an observation past the server ZIP limits cannot be downloaded', () => {
  const choices = planChoices([{ name: 'Big', inspection: { ...both, imageBytes: 5000 } }]);
  assert.equal(choices.images.ok, false);
  assert.match(choices.images.reason, /Too large.*Big/);
});

// -- names --------------------------------------------------------------------

test('frames are FITS, fpacked or not; star files are .star', () => {
  for (const name of ['a.fits', 'dir/b.FIT', 'c.fts', 'd.fits.fz']) assert.ok(isFrameName(name), name);
  for (const name of ['MANIFEST.json', 'a.star', '._a.fits', 'a.fz']) assert.ok(!isFrameName(name), name);
  assert.ok(isStarName('stars/a.star'));
  assert.ok(!isStarName('a.fits'));
});

test('a run folder name has no path separators', () => {
  assert.equal(runFolder('XO-6/b: night 1'), 'XO-6-b- night 1');
  assert.equal(runFolder('  '), 'asterism');
});

// -- ZIP reading ----------------------------------------------------------------

test('a stored ZIP reads back, directory and contents', async () => {
  const zip = makeZip([
    { name: 'obs/frame1.fits', data: 'SIMPLE  =  T' },
    { name: 'obs/', data: '' },
    { name: 'MANIFEST.json', data: '{}' },
  ]);
  const entries = await readZip(zip);
  assert.deepEqual(entries.map((e) => e.name), ['obs/frame1.fits', 'MANIFEST.json']);
  assert.equal(await text(await zipEntryBlob(zip, entries[0])), 'SIMPLE  =  T');
});

test('a streamed ZIP (sizes only in the directory) reads back', async () => {
  const zip = makeZip([
    { name: 'a.fits.fz', data: 'first frame' },
    { name: 'b.star', data: '{"star_lists": []}' },
  ], { streamed: true });
  const entries = await readZip(zip);
  assert.equal(entries[1].size, 18);
  assert.equal(await text(await zipEntryBlob(zip, entries[0])), 'first frame');
  assert.equal(await text(await zipEntryBlob(zip, entries[1])), '{"star_lists": []}');
});

test('a deflated ZIP is inflated', async () => {
  const body = 'x'.repeat(5000);
  const zip = makeZip([{ name: 'a.star', data: body }], { method: 8 });
  const [entry] = await readZip(zip);
  assert.ok(entry.compressedSize < entry.size);
  assert.equal(await text(await zipEntryBlob(zip, entry)), body);
});

test('something that is not a ZIP is refused', async () => {
  await assert.rejects(readZip(new Blob(['<html>error</html>'])), /not a ZIP/);
});

// -- downloads ------------------------------------------------------------------

function streamResponse(status, chunks) {
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  });
  return new Response(body, { status });
}

test('a download body is gathered into one Blob with progress', async () => {
  const seen = [];
  const blob = await bodyToBlob(streamResponse(200, ['ab', 'cd', 'e']), (n) => seen.push(n));
  assert.equal(await text(blob), 'abcde');
  assert.deepEqual(seen, [2, 4, 5]);
});

test('the observation ZIP is fetched with the key, and errors carry the server message', async () => {
  const calls = [];
  const answers = [
    streamResponse(200, ['PK']),
    new Response(JSON.stringify({ success: false, error: { message: 'Too many files' } }), { status: 413 }),
  ];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return answers.shift();
  };
  const client = makeClient({ fetchFn, origin: ORIGIN, auth: { kind: 'key', header: 'Basic k' } });
  const blob = await client.observationZip('obs 1');
  assert.equal(await text(blob), 'PK');
  assert.equal(calls[0].url, `${ORIGIN}/api/v1/observations/obs%201/download.zip?format=raw`);
  assert.equal(calls[0].init.headers.Authorization, 'Basic k');
  assert.equal(calls[0].init.credentials, 'omit');
  await assert.rejects(client.observationZip('x'), (err) => err.status === 413 && /Too many files/.test(err.message));
});

test('star files are fetched by id as one ZIP', async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return streamResponse(200, ['PK']);
  };
  const client = makeClient({ fetchFn, origin: ORIGIN, auth: { kind: 'key', header: 'Basic k' } });
  await client.filesZip(['f1', 'f2']);
  assert.equal(calls[0].url, `${ORIGIN}/api/v1/user-files/download/`);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { fileIds: ['f1', 'f2'], format: 'zip' });
});

test('star file ids are collected across pages, frames left out', async () => {
  const pages = [
    { files: [...Array(1000)].map((_, i) => ({ _id: `s${i}`, file_type: i % 2 ? 'starlist' : 'fits' })),
      pagination: { totalPages: 2 } },
    { files: [{ _id: 'last', file_type: 'starlist' }], pagination: { totalPages: 2 } },
  ];
  const urls = [];
  const client = {
    files: async (id, page, limit) => {
      urls.push([id, page, limit]);
      return pages[page - 1];
    },
  };
  const ids = await starFileIds(client, 'o');
  assert.equal(ids.length, 501);
  assert.equal(ids[500], 'last');
  assert.deepEqual(urls, [['o', 1, 1000], ['o', 2, 1000]]);
});
