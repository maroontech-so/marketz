'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('dns');
const { downloadVerifiedImage, imageMimeFromSignature } = require('../lib/extract');

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10,
  0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

function mockPublicNetwork(t, fetchImpl) {
  t.mock.method(dns.promises, 'lookup', PUBLIC_DNS);
  t.mock.method(globalThis, 'fetch', fetchImpl);
}

test('identifies supported raster image signatures', () => {
  assert.equal(imageMimeFromSignature(JPEG), 'image/jpeg');
  assert.equal(imageMimeFromSignature(Buffer.from('<html>this is not an image</html>')), null);
});

test('downloads and verifies a real JPEG before returning cacheable bytes', async (t) => {
  mockPublicNetwork(t, async () => new Response(JPEG, {
    status: 200,
    headers: { 'content-type': 'image/jpeg', 'content-length': String(JPEG.length) },
  }));

  const image = await downloadVerifiedImage('https://publisher.example/media/story.jpg');
  assert.ok(image);
  assert.equal(image.contentType, 'image/jpeg');
  assert.equal(image.sizeBytes, JPEG.length);
  assert.equal(image.buffer.toString('hex'), JPEG.toString('hex'));
  assert.match(image.sha256, /^[a-f0-9]{64}$/);
  assert.equal(image.url, 'https://publisher.example/media/story.jpg');
});

test('rejects HTML responses even when the URL looks like an image', async (t) => {
  mockPublicNetwork(t, async () => new Response('<html>blocked</html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  }));

  await assert.rejects(
    downloadVerifiedImage('https://publisher.example/media/story.jpg'),
    /supported raster image/
  );
});

test('rejects a declared image whose bytes have a different signature', async (t) => {
  mockPublicNetwork(t, async () => new Response(JPEG, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }));

  await assert.rejects(
    downloadVerifiedImage('https://publisher.example/media/story.png'),
    /does not match/
  );
});

test('rejects private network targets before making a request', async (t) => {
  let requested = false;
  t.mock.method(globalThis, 'fetch', async () => {
    requested = true;
    return new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } });
  });

  await assert.rejects(
    downloadVerifiedImage('http://127.0.0.1/private.jpg'),
    /Private image address/
  );
  assert.equal(requested, false);
});

test('validates every redirect target and rejects redirects to private networks', async (t) => {
  let calls = 0;
  mockPublicNetwork(t, async () => {
    calls += 1;
    return new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1/internal.jpg' },
    });
  });

  await assert.rejects(
    downloadVerifiedImage('https://publisher.example/story.jpg'),
    /Private image address/
  );
  assert.equal(calls, 1);
});

test('rejects images larger than the configured download limit', async (t) => {
  const oversized = Buffer.concat([JPEG, Buffer.alloc(100)]);
  mockPublicNetwork(t, async () => new Response(oversized, {
    status: 200,
    headers: { 'content-type': 'image/jpeg', 'content-length': String(oversized.length) },
  }));

  await assert.rejects(
    downloadVerifiedImage('https://publisher.example/large.jpg', { maxBytes: 32 }),
    /exceeds 32 byte limit/
  );
});
