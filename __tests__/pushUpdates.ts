import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  connect,
  constants,
  createServer,
  type ServerHttp2Stream,
} from 'node:http2';
import { it, type TestContext } from 'node:test';

import { Template } from '../dist/index.js';

async function setup(
  t: TestContext,
  respond: (stream: ServerHttp2Stream) => void,
) {
  const server = createServer();
  server.on('stream', (stream, headers) => {
    assert.equal(headers[':method'], 'POST');
    assert.equal(headers[':path'], '/3/device/test%2Ftoken');
    stream.resume();
    stream.once('end', () => respond(stream));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const session = connect('http://127.0.0.1:' + address.port);
  t.after(() => {
    session.destroy();
    server.close();
  });
  // Supply a local HTTP/2 session in place of a certificate-backed Apple connection.
  const template = new Template();
  Object.assign(template, { apn: session });
  return template;
}

it('returns the APNs status, request ID and empty success body', async t => {
  const template = await setup(t, stream => {
    stream.respond({ ':status': 200, 'apns-id': 'example' });
    stream.end();
  });
  const { headers, body } =
    await template.pushUpdatesWithResponse('test/token');
  assert.equal(headers[':status'], 200);
  assert.equal(headers['apns-id'], 'example');
  assert.equal(body, '');
});

it('returns the complete rejection body across HTTP/2 frames', async t => {
  const template = await setup(t, stream => {
    stream.respond({ ':status': 410 });
    stream.write('{"reason":"Unregistered",');
    setImmediate(() => stream.end('"timestamp":1700000000000}'));
  });
  const { headers, body } =
    await template.pushUpdatesWithResponse('test/token');
  assert.equal(headers[':status'], 410);
  assert.equal(body, '{"reason":"Unregistered","timestamp":1700000000000}');
});

it('keeps pushUpdates headers-only even before the body ends', async t => {
  const pending = Promise.withResolvers<ServerHttp2Stream>();
  const template = await setup(t, stream => {
    pending.resolve(stream);
    stream.respond({ ':status': 400 });
  });
  const headers = await template.pushUpdates('test/token');
  assert.equal(headers[':status'], 400);
  (await pending.promise).end('{"reason":"BadDeviceToken"}');
});

it('rejects a stream closed before any headers arrive', async t => {
  const template = await setup(t, stream =>
    stream.close(constants.NGHTTP2_CANCEL),
  );
  await assert.rejects(
    template.pushUpdatesWithResponse('test/token'),
    /closed|aborted|reset/i,
  );
});

it('rejects a reset instead of returning a partial APNs body', async t => {
  const template = await setup(t, stream => {
    stream.respond({ ':status': 410 });
    stream.write('{"reason":', () => stream.close(constants.NGHTTP2_CANCEL));
  });
  await assert.rejects(
    template.pushUpdatesWithResponse('test/token'),
    /closed|aborted|reset/i,
  );
});

it('rejects a stalled response after headers', { timeout: 10000 }, async t => {
  const template = await setup(t, stream => stream.respond({ ':status': 400 }));
  await assert.rejects(
    template.pushUpdatesWithResponse('test/token'),
    /timeout/,
  );
});
