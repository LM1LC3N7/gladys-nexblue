// -----------------------------------------------------------------------------
// The app on the REAL clock, sped up 20 times (30 s of the interval are 1.5 s,
// but it is the real clock: it moves between any two reads of it), against a
// real local TCP server answering Modbus TCP like the fake NexBlue: the polls
// really start at the interval, never sooner, on one connection at a time,
// and a stop goes at once. Everything is closed in `t.after` (a test that
// fails never leaves a timer or a server behind).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { NexBlueApp } from '../src/app.js';
import { memoryStore } from '../src/store.js';
import { SERIAL, fakeNexBlue } from './fixtures/fakeNexBlue.js';
import { measurePeriod, realClock, spyOn } from './kit/clock.mjs';
import { tcpServer } from './kit/tcp.mjs';

const SPEED = 20;
const INTERVAL = 30_000;

test('real clock x20: a poll every interval, one connection, a stop at once', async (t) => {
  const immediate = { setTimeout: (fn) => (fn(), 0), clearTimeout() {} };
  const dev = fakeNexBlue({ timers: immediate });
  // The fake answers through a socket-like object: its answer is the TCP answer.
  const device = await tcpServer({
    onData: (chunk) =>
      new Promise((resolve) => {
        dev.handle({ destroyed: false, emit: (_event, data) => resolve(data) }, chunk);
      }),
    latencyMs: 2,
  });
  const clock = realClock({ speed: SPEED });
  const gladys = createFakeGladys({ config: {} });
  await gladys.connect();
  const quiet = () => {};
  const app = new NexBlueApp({
    gladys,
    logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
    now: clock.now,
    clock: clock.monotonic,
    timers: clock.timers,
    store: memoryStore(),
  });
  const spy = spyOn(app, 'run', clock);
  t.after(async () => {
    spy.restore();
    app.shutdown();
    clock.close();
    await device.close();
  });
  await app.connected({ host: `127.0.0.1:${device.port}`, poll_interval: INTERVAL / 1000 });
  const gaps = await measurePeriod(spy, { count: 3, period: INTERVAL });
  assert.equal(gaps.length, 2);
  assert.ok(device.peak <= 1, `${device.peak} connections at once`);
  assert.equal(gladys.fake.connectionStatus.connected, true);
  const started = clock.monotonic();
  await app.setValue(undefined, {
    external_id: `ext:test-integration:nexblue:${SERIAL}:stop`,
  });
  assert.equal(dev.ifStart, 0);
  assert.ok(clock.monotonic() - started < 3500, 'within the ack budget');
  assert.ok(clock.timersSet < 300, `${clock.timersSet} timers`);
});

test('real clock x20: the current kept alive is written again every third of the timeout, slow charger', async (t) => {
  const immediate = { setTimeout: (fn) => (fn(), 0), clearTimeout() {} };
  const dev = fakeNexBlue({ timers: immediate });
  dev.setHolding(1004, 30, 'u32');
  const clock = realClock({ speed: SPEED });
  // Every Current Limit write (function 16), on the clock of the app.
  const writes = [];
  const device = await tcpServer({
    onData: (chunk) =>
      new Promise((resolve) => {
        if (chunk[7] === 16) writes.push(clock.monotonic());
        dev.handle({ destroyed: false, emit: (_event, data) => resolve(data) }, chunk);
      }),
    // 30 ms per answer: 0.6 s of the clock of the app, ~5 s for a whole session.
    latencyMs: 30,
  });
  const gladys = createFakeGladys({ config: {} });
  await gladys.connect();
  const quiet = () => {};
  const app = new NexBlueApp({
    gladys,
    logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
    now: clock.now,
    clock: clock.monotonic,
    timers: clock.timers,
    store: memoryStore(),
  });
  t.after(async () => {
    app.shutdown();
    clock.close();
    await device.close();
  });
  await app.connected({
    host: `127.0.0.1:${device.port}`,
    poll_interval: 600,
    allow_commands: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  // A slow charger may answer "sent, without confirmation": not what is measured here.
  await app
    .setValue(undefined, { external_id: `ext:test-integration:nexblue:${SERIAL}:set-current` }, 10)
    .catch(() => {});
  const started = writes.length;
  const deadline = Date.now() + 10_000;
  while (writes.length < started + 6 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const kept = writes.slice(started);
  assert.ok(kept.length >= 6, `${kept.length} writes`);
  const gaps = kept.slice(1).map((at, i) => at - kept[i]);
  // A third of 30 s, counted from the start of each read (a session takes ~4 s
  // here: counted from its end, the gap would be ~14 s): the median says so, 2 s
  // of margin. A hiccup of a loaded machine may stretch one gap (a real second
  // is 20 s here): none may reach the 30 s of the timeout.
  const sorted = [...gaps].sort((x, y) => x - y);
  const median = sorted[Math.floor(sorted.length / 2)];
  assert.ok(median <= 12_000, `median ${Math.round(median)} ms between two writes`);
  for (const gap of gaps) assert.ok(gap <= 25_000, `${Math.round(gap)} ms between two writes`);
  assert.ok(device.peak <= 1, `${device.peak} connections at once`);
});
