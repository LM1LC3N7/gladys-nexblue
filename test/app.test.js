// -----------------------------------------------------------------------------
// The app end to end: the SDK's fake Gladys, the exact wiring of the
// container, a fake NexBlue charger (Modbus TCP), the virtual clock of the kit
// (it moves at every read).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLE as R } from '../src/constants.js';
import { memoryStore } from '../src/store.js';
import { HOST, MODEL, NOW, SERIAL, UNIT, fakeNexBlue } from './fixtures/fakeNexBlue.js';
import { ALLOW, CFG, DEVICE, MINUTE, SECOND, feature, ok, refused, setup } from './helpers.js';
import { testClock } from './kit/clock.mjs';

/** Advances the clock by `step` until `cond()`, at most `rounds` times: throws then (never hangs). */
async function until(cond, advance, step, rounds) {
  for (let i = 0; i < rounds; i += 1) {
    if (cond()) return;
    await advance(step, step);
  }
  if (!cond()) throw new Error(`condition not met after ${rounds} steps of ${step} ms`);
}

const identityReads = (dev) => dev.reads().filter((r) => r.address === 0).length;
const TARGET = { host: HOST, port: 502, unitId: UNIT };

test('a read: the device of its serial, the states, the badge, the status', async () => {
  const { gladys, state, stop, dev, app } = await setup();
  try {
    const device = gladys.fake.discoveredDevices[0];
    assert.equal(device.external_id, DEVICE);
    assert.ok(device.params.some((p) => p.name === 'NEXBLUE_SERIAL' && p.value === SERIAL));
    assert.ok(device.params.some((p) => p.name === 'firmware' && p.value === '03.09.90'));
    assert.equal(device.model, `NexBlue ${MODEL}`);
    assert.ok(device.name.length <= 30);
    assert.equal(app.order, 'CDAB', 'the order found from the Date');
    assert.equal(state(R.STATUS).text, 'Charging');
    assert.equal(state(R.CONNECTOR).state, 1);
    assert.equal(state(R.CHARGING_STATE).state, 0);
    assert.equal(state(R.PLUGGED).state, 1);
    assert.equal(state(R.ERROR).state, 0);
    assert.equal(state(R.STOPPED).state, 0);
    assert.equal(state(R.FALLBACK).state, 0);
    assert.equal(state(R.POWER).state, 11040);
    assert.equal(state(R.CURRENT_L1).state, 16);
    assert.equal(state(R.CURRENT_L2).state, 15.9);
    assert.equal(state(R.VOLTAGE_L3).state, 232);
    assert.equal(state(R.ENERGY_INDEX).state, 1234.567);
    assert.equal(state(R.SESSION_ENERGY).state, 5.432);
    assert.equal(state(R.CURRENT_LIMIT).state, 16);
    assert.equal(state(R.SET_CURRENT).text, '16');
    assert.equal(gladys.fake.connectionStatus.connected, true);
    assert.match(gladys.fake.connectionStatus.message.fr, new RegExp(SERIAL));
    assert.equal(dev.maxOpen, 1);
    assert.equal(dev.writes().length, 0, 'read only by default');
    const select = device.features.find((f) => f.external_id === feature(R.SET_CURRENT));
    assert.deepEqual(
      select.supported_options.map((o) => o.value),
      ['6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16'],
    );
    for (const role of [R.STOP, R.START, R.SET_CURRENT]) {
      const f = device.features.find((x) => x.external_id === feature(role));
      assert.notEqual(f.type, 'binary', `${role} is never a switch`);
    }
  } finally {
    stop();
  }
});

test('every order of the 32-bit values reads the same charger; the order is kept in /data', async () => {
  for (const order of ['ABCD', 'BADC', 'DCBA']) {
    const clock = testClock({ start: NOW });
    const dev = fakeNexBlue({ timers: clock.timers, now: clock.monotonic, order });
    const store = memoryStore();
    const { app, state, stop } = await setup({ clock, dev, store });
    try {
      assert.equal(app.order, order);
      assert.equal(store.data.order, order);
      assert.equal(state(R.POWER).state, 11040, order);
      assert.equal(state(R.ENERGY_INDEX).state, 1234.567, order);
    } finally {
      stop();
    }
  }
});

test('a charger clock not set: no number read, the current refused, the stop works', async () => {
  const clock = testClock({ start: NOW });
  const dev = fakeNexBlue({ timers: clock.timers, now: clock.monotonic });
  dev.setInput(38, 0, 'u32');
  const { gladys, app, press, state, stop } = await setup({ clock, dev, config: ALLOW });
  try {
    assert.equal(app.order, undefined);
    assert.equal(state(R.STATUS).text, 'Charging');
    assert.equal(state(R.POWER), undefined, 'never a number in a guessed order');
    assert.match(gladys.fake.connectionStatus.message.fr, /ordre des valeurs 32 bits/);
    refused(await press(R.SET_CURRENT, '10'), /ordre des valeurs 32 bits/);
    assert.equal(dev.limitWrites().length, 0);
    ok(await press(R.STOP, 1));
    assert.equal(dev.ifStart, 0);
  } finally {
    stop();
  }
  // The order kept in /data reads the same charger after a restart, its clock not set.
  const clock2 = testClock({ start: NOW });
  const dev2 = fakeNexBlue({ timers: clock2.timers, now: clock2.monotonic, order: 'DCBA' });
  dev2.setInput(38, 0, 'u32');
  const again = await setup({
    clock: clock2,
    dev: dev2,
    config: ALLOW,
    store: memoryStore({ order: 'DCBA', orderSerial: SERIAL }),
  });
  try {
    assert.equal(again.state(R.POWER).state, 11040, 'read in the order kept for this serial');
    assert.match(
      again.gladys.fake.connectionStatus.message.fr,
      /date de la borne n’est pas réglée/,
    );
    // Never written in an order its own session did not confirm by the Date.
    refused(await again.press(R.SET_CURRENT, '10'), /pas été confirmé par la date/);
    assert.equal(dev2.limitWrites().length, 0);
  } finally {
    again.stop();
  }
});

test('a charger replaced by one in DCBA, its clock not set: no number read, nothing written', async () => {
  const clock = testClock({ start: NOW });
  const dev = fakeNexBlue({ timers: clock.timers, now: clock.monotonic, order: 'DCBA' });
  dev.setInput(38, 0, 'u32');
  // /data: the order of the charger of before (another serial) at the same address.
  const store = memoryStore({ order: 'CDAB', orderSerial: 'NB0000OLD000' });
  const { gladys, app, press, state, stop } = await setup({ clock, dev, store, config: ALLOW });
  try {
    assert.equal(app.order, undefined, 'the order of another serial is never taken');
    assert.equal(state(R.POWER), undefined, 'never 0 W from a wrong order');
    assert.match(gladys.fake.connectionStatus.message.fr, /ordre des valeurs 32 bits/);
    refused(await press(R.SET_CURRENT, '10'), /ordre des valeurs 32 bits/);
    assert.equal(dev.limitWrites().length, 0);
    ok(await press(R.STOP, 1));
    assert.equal(dev.ifStart, 0);
  } finally {
    stop();
  }
});

test('the rewriting: nothing written once the Date no longer confirms the order', async () => {
  const { app, press, stop, dev, advance } = await setup({
    config: { ...ALLOW, poll_interval: 600 },
  });
  try {
    dev.setHolding(1004, 30, 'u32');
    ok(await press(R.SET_CURRENT, '10'));
    await advance(30 * SECOND, 100);
    dev.setInput(38, 0, 'u32');
    await advance(20 * SECOND, 100);
    const writes = dev.limitWrites().length;
    await advance(60 * SECOND, 100);
    assert.equal(dev.limitWrites().length, writes, 'no write in an order not confirmed');
    assert.equal(app.heartbeat?.error, 'order not confirmed');
  } finally {
    stop();
  }
});

test('nothing published without a serial number; another serial is another device', async () => {
  const clock = testClock({ start: NOW });
  const dev = fakeNexBlue({ timers: clock.timers, now: clock.monotonic });
  dev.setText(16, '', 12);
  const { gladys, state, stop, advance } = await setup({ clock, dev, create: false });
  try {
    assert.equal(gladys.fake.discoveredDevices.length, 0);
    assert.equal(gladys.fake.connectionStatus.connected, false);
    assert.match(gladys.fake.connectionStatus.message.fr, /numéro de série/);
    dev.setText(16, SERIAL, 12);
    await advance(31 * SECOND, 100);
    assert.equal(gladys.fake.discoveredDevices.at(-1).external_id, DEVICE);
    await gladys.fake.deviceCreated(gladys.fake.discoveredDevices.at(-1));
    await advance(31 * SECOND, 100);
    // Another charger at the address: a new device, never its values on the first one.
    dev.setText(16, 'OTHER0001', 12);
    dev.setInput(126, 7000);
    await advance(31 * SECOND, 100);
    assert.notEqual(state(R.POWER).state, 7000);
    assert.ok(
      gladys.fake.discoveredDevices.some((d) => d.external_id.endsWith(':nexblue:OTHER0001')),
    );
  } finally {
    stop();
  }
});

test('the stop: without the option, confirmed by the read back, within the ack budget', async () => {
  const { app, fire, stop, dev, advance, state, clock } = await setup();
  try {
    const started = clock.monotonic();
    const ack = fire(R.STOP, 1);
    await advance(3500, 10);
    ok(await ack);
    assert.ok(clock.monotonic() - started <= 3600);
    assert.equal(dev.ifStart, 0);
    assert.deepEqual(
      dev.writes().map((w) => [w.fc, w.address, w.value]),
      [[6, 1006, 0]],
    );
    assert.equal(app.stopGuard, undefined);
    await advance(10 * SECOND, 100);
    assert.equal(state(R.STOPPED).state, 1);
    assert.equal(state(R.STATUS).text, 'SuspendedEVSE');
    // Any value of the button stops (never refused for its value).
    const again = fire(R.STOP, 'anything');
    await advance(4 * SECOND, 50);
    ok(await again);
  } finally {
    stop();
  }
});

test('a stop not applied is written again every 15 s, kept in /data, never ended by time', async () => {
  const store = memoryStore();
  const { app, press, stop, dev, advance } = await setup({ store });
  try {
    dev.ignoreWrites = true;
    refused(await press(R.STOP, 1), /sans confirmation/);
    assert.ok(app.stopGuard);
    assert.equal(store.data.stops[0].from, 1);
    assert.match(
      (await app.testConnection()).fr,
      /arrêt n’est pas encore vu appliqué/,
      'the status says so',
    );
    const before = dev.stopWrites().length;
    await advance(10 * MINUTE, 100);
    assert.ok(dev.stopWrites().length - before >= 30, `${dev.stopWrites().length - before}`);
    assert.ok(app.stopGuard, 'never ended by time');
    dev.ignoreWrites = false;
    await advance(20 * SECOND, 100);
    assert.equal(app.stopGuard, undefined);
    assert.deepEqual(store.data.stops, []);
    assert.equal(dev.ifStart, 0);
  } finally {
    stop();
  }
});

test('/data stuck: the stop still leaves at once, its checks keep their pace', async () => {
  const store = memoryStore();
  const { app, fire, stop, dev, advance, clock } = await setup({ store });
  try {
    store.hang = new Promise(() => {});
    dev.ignoreWrites = true;
    const first = fire(R.STOP, 1);
    await advance(400, 10);
    assert.equal(dev.stopWrites().length, 1, 'left within 400 ms of the click');
    await advance(4 * SECOND, 50);
    refused(await first, /sans confirmation/);
    const times = [];
    let count = dev.stopWrites().length;
    for (let i = 0; i < 600; i += 1) {
      await advance(100, 100);
      if (dev.stopWrites().length !== count) {
        count = dev.stopWrites().length;
        times.push(clock.monotonic());
      }
    }
    assert.ok(times.length >= 3, 'checked and written again with /data stuck');
    for (let i = 1; i < times.length; i += 1) {
      assert.ok(times[i] - times[i - 1] <= 15_600, `${times[i] - times[i - 1]} ms`);
    }
    assert.ok(app.stopGuard);
  } finally {
    stop();
  }
});

test('after a restart, a stop kept in /data is written before the configuration is read', async () => {
  const clock = testClock({ start: NOW });
  const dev = fakeNexBlue({ timers: clock.timers, now: clock.monotonic });
  const store = memoryStore({
    stop: { ...TARGET, since: NOW - MINUTE, written: true, from: 1 },
  });
  const { stop } = await setup({ clock, dev, store, boot: true, getConfigFails: 3 });
  try {
    assert.equal(dev.ifStart, 0);
    assert.deepEqual(
      [dev.writes()[0].fc, dev.writes()[0].address, dev.writes()[0].value],
      [6, 1006, 0],
    );
  } finally {
    stop();
  }
});

test('a stop never sent (charger down) is kept, retried every 15 s, never abandoned, then applied', async () => {
  const store = memoryStore();
  const { app, fire, stop, dev, advance } = await setup({ store });
  try {
    dev.down = true;
    const ack = fire(R.STOP, 1);
    await advance(5 * SECOND, 50);
    refused(await ack, /pas encore pu partir/);
    assert.equal(store.data.stops.length, 1);
    assert.equal(store.data.stops[0].written, false);
    await advance(30 * MINUTE, 1000);
    assert.ok(app.stopGuard, 'still held while the charger is down, whatever the time');
    dev.down = false;
    await advance(20 * SECOND, 100);
    assert.equal(dev.ifStart, 0);
    assert.equal(app.stopGuard, undefined);
  } finally {
    stop();
  }
});

test('the stop goes whatever: read stuck, backoff, queue full, order unknown', async () => {
  const { app, fire, press, stop, dev, advance } = await setup({ config: ALLOW });
  try {
    // A read stuck on a silent block: the stop ends it and goes.
    dev.silent.add(102);
    app.clearTimer();
    app.lastAttemptAt = -Infinity;
    const reading = app.tick();
    await advance(200, 10);
    dev.silent.clear();
    const quick = fire(R.STOP, 1);
    await advance(400, 10);
    assert.equal(dev.ifStart, 0, 'written within 400 ms');
    await advance(5 * SECOND, 50);
    ok(await quick);
    await advance(SECOND);
    await reading;
    // Backoff: the charger was down for the reads, back for the stop.
    dev.holding.set(1006, 1);
    dev.down = true;
    app.clearTimer();
    app.lastAttemptAt = -Infinity;
    const failing = app.tick();
    await advance(SECOND);
    await failing;
    assert.equal(app.unit.online, false);
    dev.down = false;
    app.order = undefined;
    ok(await press(R.STOP, 1));
    assert.equal(dev.ifStart, 0);
    // Queue full of slow commands: the stop still goes, at once.
    dev.delay = 100;
    const acks = [];
    for (let i = 0; i < 20; i += 1) acks.push(fire(R.SET_CURRENT, String(6 + (i % 5))));
    await advance(50, 10);
    const full = await Promise.race([
      Promise.all(acks.slice(17)),
      new Promise((r) => setImmediate(r)),
    ]);
    assert.ok(full, 'the commands beyond the queue are refused at once');
    for (const ack of full) refused(ack, /Trop de commandes/);
    dev.holding.set(1006, 1);
    const stopped = fire(R.STOP, 1);
    await advance(5 * SECOND, 50);
    ok(await stopped);
    assert.equal(dev.ifStart, 0);
    await advance(20 * SECOND, 100);
    await Promise.all(acks);
    assert.equal(dev.maxOpen, 1);
  } finally {
    stop();
  }
});

test('nothing clicked before a stop leaves after it', async () => {
  const { fire, stop, dev, advance } = await setup({ config: ALLOW });
  try {
    dev.delay = 200;
    const started = fire(R.START, 1);
    const current = fire(R.SET_CURRENT, '10');
    await advance(150, 10);
    const stopped = fire(R.STOP, 1);
    await advance(10 * SECOND, 50);
    ok(await stopped);
    refused(await current);
    await started;
    const writes = dev.writes();
    const at = writes.findIndex((w) => w.fc === 6 && w.value === 0);
    assert.ok(at >= 0);
    assert.equal(writes.slice(at + 1).length, 0, 'nothing after the stop');
    assert.equal(dev.ifStart, 0);
  } finally {
    stop();
  }
});

test('a stop clicked while the configuration cannot be read goes to the charger of the last read', async () => {
  const clock = testClock({ start: NOW });
  const dev = fakeNexBlue({ timers: clock.timers, now: clock.monotonic });
  const store = memoryStore({ target: TARGET });
  const { press, stop } = await setup({ clock, dev, store, getConfigFails: 100, create: false });
  try {
    ok(await press(R.STOP, 1));
    assert.equal(dev.ifStart, 0);
  } finally {
    stop();
  }
});

test('under OCPP control: the stop and the start refused by the charger, the status says so', async () => {
  const { gladys, app, press, stop, dev, advance } = await setup({ config: ALLOW });
  try {
    dev.ocpp = true;
    refused(await press(R.STOP, 1), /refusé l’arrêt .*OCPP/);
    assert.equal(dev.ifStart, 1);
    await advance(31 * SECOND, 100);
    assert.match(gladys.fake.connectionStatus.message.fr, /OCPP/);
    dev.holding.set(1006, 0);
    await app.stop();
  } finally {
    stop();
  }
  const other = await setup({ config: ALLOW });
  try {
    other.dev.holding.set(1006, 0);
    other.dev.ocpp = true;
    refused(await other.press(R.START, 1), /Refusée par la borne .*OCPP/);
  } finally {
    other.stop();
  }
});

test('start: refused without the option; with it IF_START 1, confirmed; already started: nothing sent', async () => {
  const { app, press, stop, dev } = await setup();
  try {
    dev.holding.set(1006, 0);
    refused(await press(R.START, 1), /désactivés/);
    refused(await press(R.START, 2), /inattendue/);
    assert.equal(dev.writes().length, 0);
    await app.configUpdated(ALLOW);
    ok(await press(R.START, 1));
    assert.equal(dev.ifStart, 1);
    assert.deepEqual(
      dev.writes().map((w) => [w.fc, w.address, w.value]),
      [[6, 1006, 1]],
    );
    ok(await press(R.START, 1));
    assert.equal(dev.writes().length, 1, 'already started: nothing sent');
  } finally {
    stop();
  }
});

test('with a stop held, a start writes (never "already done") and lets the stop go', async () => {
  const { app, press, stop, dev, advance } = await setup({ config: ALLOW });
  try {
    dev.ignoreWrites = true;
    refused(await press(R.STOP, 1), /sans confirmation/);
    assert.ok(app.stopGuard);
    dev.ignoreWrites = false;
    ok(await press(R.START, 1));
    assert.equal(dev.startWrites().length, 1);
    assert.equal(app.stopGuard, undefined);
    await advance(MINUTE, 100);
    assert.equal(dev.ifStart, 1, 'the older stop is never written again');
  } finally {
    stop();
  }
});

test('a start or a current while a stop runs is refused', async () => {
  const { fire, stop, dev, advance } = await setup({ config: ALLOW });
  try {
    dev.delay = 300;
    const stopped = fire(R.STOP, 1);
    await advance(50, 10);
    refused(await fire(R.SET_CURRENT, '10'), /arrêt est en cours/);
    refused(await fire(R.START, 1), /arrêt est en cours/);
    await advance(5 * SECOND, 50);
    ok(await stopped);
    assert.equal(dev.startWrites().length + dev.limitWrites().length, 0);
  } finally {
    stop();
  }
});

test('the charging current: bounded on arrival, by the ceiling and the maximum read, as a FLOAT32', async () => {
  const { app, press, stop, dev } = await setup({ config: ALLOW });
  try {
    refused(await press(R.SET_CURRENT, '5'), /entre 6 A et 16 A/);
    refused(await press(R.SET_CURRENT, '17'), /entre 6 A et 16 A/);
    refused(await press(R.SET_CURRENT, '10.5'), /nombre entier/);
    refused(await press(R.SET_CURRENT, ''), /nombre entier/);
    assert.equal(dev.writes().length, 0);
    ok(await press(R.SET_CURRENT, '10'));
    const write = dev.limitWrites()[0];
    assert.deepEqual([write.fc, write.address, write.count, write.value], [16, 1000, 2, 10]);
    assert.equal(dev.float(1000), 10);
    // The Max Charging Current read (136) lowers the ceiling.
    dev.setInput(136, 8);
    refused(await press(R.SET_CURRENT, '9'), /entre 6 A et 8 A/);
    await app.configUpdated({ ...ALLOW, max_current: 32 });
    dev.setInput(136, 32);
    ok(await press(R.SET_CURRENT, '32'));
    assert.equal(dev.float(1000), 32);
  } finally {
    stop();
  }
});

test('the Max Charging Current (136): read at 0, under 6 A or unreadable, nothing is written', async () => {
  const { press, stop, dev } = await setup({ config: { ...ALLOW, max_current: 32 } });
  try {
    for (const value of [0, 3]) {
      dev.setInput(136, value);
      refused(await press(R.SET_CURRENT, '10'), /maximal de la borne .* inconnu ou sous 6 A/);
    }
    dev.setInput(136, Number.NaN);
    refused(await press(R.SET_CURRENT, '10'), /maximal de la borne .* inconnu ou sous 6 A/);
    assert.equal(dev.limitWrites().length, 0, 'never 32 A by default');
  } finally {
    stop();
  }
});

test('the rewriting never goes above the Max Charging Current read in its own session', async () => {
  const { gladys, app, press, stop, dev, advance } = await setup({
    config: { ...ALLOW, poll_interval: 600 },
  });
  try {
    dev.setHolding(1004, 120, 'u32');
    ok(await press(R.SET_CURRENT, '16'));
    await advance(15 * SECOND, 100);
    // 136 unreadable this time: nothing written, the rewriting kept.
    dev.setInput(136, Number.NaN);
    const before = dev.limitWrites().length;
    await advance(45 * SECOND, 100);
    assert.equal(dev.limitWrites().length, before, 'no write without the maximum');
    assert.ok(app.heartbeat, 'kept while 136 is not read');
    // Lowered to 10 A in the NexBlue app: never written above it, the rewriting ends.
    dev.setInput(136, 10);
    await advance(45 * SECOND, 100);
    assert.equal(app.heartbeat, undefined);
    assert.equal(dev.limitWrites().length, before);
    assert.match(gladys.fake.connectionStatus.message.fr, /ne réécrit plus .* limite de repli/);
    // Read at 0: the same.
    dev.setInput(136, 32);
    ok(await press(R.SET_CURRENT, '12'));
    dev.setInput(136, 0);
    await advance(45 * SECOND, 100);
    assert.equal(app.heartbeat, undefined);
    assert.ok(dev.limitWrites().every((w) => w.value <= 16));
  } finally {
    stop();
  }
});

test('the rewriting: another charger at the address never receives the current', async () => {
  const { app, press, stop, dev, advance, gladys } = await setup({
    config: { ...ALLOW, poll_interval: 600 },
  });
  try {
    dev.setHolding(1004, 30, 'u32');
    ok(await press(R.SET_CURRENT, '10'));
    await advance(15 * SECOND, 100);
    dev.setText(16, 'NB9999ZZ0000', 12);
    await advance(5 * SECOND, 100);
    const writes = dev.limitWrites().length;
    await advance(60 * SECOND, 100);
    assert.equal(dev.limitWrites().length, writes, 'never written to another serial');
    assert.equal(app.heartbeat?.error, 'identity');
    const status = gladys.fake.connectionStatus.message.fr;
    assert.match(status, /Réécriture .* suspendue/);
    assert.doesNotMatch(status, /réécrit la limite de courant/);
  } finally {
    stop();
  }
});

test('the fallback timeout unknown or out of 30 s-30 min: written again every 10 s', async () => {
  for (const timeout of [0, 86_400]) {
    const clock = testClock({ start: NOW });
    const dev = fakeNexBlue({ timers: clock.timers, now: clock.monotonic });
    dev.setHolding(1004, timeout, 'u32');
    const { app, press, stop, advance } = await setup({
      clock,
      dev,
      config: { ...ALLOW, poll_interval: 600 },
    });
    try {
      ok(await press(R.SET_CURRENT, '10'));
      assert.equal(app.fallbackTimeout, undefined, `${timeout} s is not a timeout of the page`);
      await advance(10 * SECOND, 100);
      const writes = dev.limitWrites().length;
      await advance(60 * SECOND, 100);
      const n = dev.limitWrites().length - writes;
      assert.ok(n >= 5 && n <= 7, `${n} writes in 60 s at ${timeout}`);
    } finally {
      stop();
    }
  }
});

test('a timeout read valid, then out of 30 s-30 min: back to 10 s, not the last one known', async () => {
  const clock = testClock({ start: NOW });
  const dev = fakeNexBlue({ timers: clock.timers, now: clock.monotonic });
  dev.setHolding(1004, 300, 'u32');
  const { app, press, stop, advance } = await setup({
    clock,
    dev,
    config: { ...ALLOW, poll_interval: 600 },
  });
  try {
    ok(await press(R.SET_CURRENT, '10'));
    assert.equal(app.fallbackTimeout, 300);
    assert.equal(app.keepAlive, 100 * SECOND);
    dev.setHolding(1004, 86_400, 'u32');
    await advance(110 * SECOND, 100);
    assert.equal(app.fallbackTimeout, undefined, 'the last value is not kept');
    assert.equal(app.keepAlive, 10 * SECOND);
  } finally {
    stop();
  }
});

test('the rewriting: one write every third of the timeout, counted from the start of each read', async () => {
  const { app, press, stop, dev, clock, advance } = await setup({
    config: { ...ALLOW, poll_interval: 600 },
  });
  try {
    dev.setHolding(1004, 30, 'u32');
    ok(await press(R.SET_CURRENT, '10'));
    // A slow charger: 600 ms per answer, a poll session of ~4 s.
    dev.delay = 600;
    const times = [];
    const handle = dev.handle;
    dev.handle = (socket, frame) => {
      if (frame[7] === 16) times.push(clock.monotonic());
      return handle(socket, frame);
    };
    await advance(2 * MINUTE, 100);
    assert.ok(app.keepAlive === 10 * SECOND && times.length >= 8, `${times.length} writes`);
    const gaps = times.slice(2).map((at, i) => at - times[i + 1]);
    for (const gap of gaps) assert.ok(gap <= 10_500, `${Math.round(gap)} ms between two writes`);
  } finally {
    stop();
  }
});

test('the rewriting waits while a stop is held for the charger', async () => {
  const { app, press, stop, dev, advance } = await setup({
    config: { ...ALLOW, poll_interval: 600 },
  });
  try {
    dev.setHolding(1004, 30, 'u32');
    ok(await press(R.SET_CURRENT, '10'));
    await advance(15 * SECOND, 100);
    // Refused by the charger (OCPP): the stop is held and written again.
    dev.ocpp = true;
    refused(await press(R.STOP, 1));
    assert.ok(app.stopGuard, 'held');
    const writes = dev.limitWrites().length;
    await advance(60 * SECOND, 100);
    assert.equal(dev.limitWrites().length, writes, 'no current written during a held stop');
    assert.ok(app.heartbeat, 'resumed once the stop is seen applied');
    dev.ocpp = false;
    await until(() => !app.stopGuard, advance, SECOND, 60);
    await advance(30 * SECOND, 100);
    assert.ok(dev.limitWrites().length > writes);
    assert.equal(dev.ifStart, 0, 'the rewriting never starts the charge');
  } finally {
    stop();
  }
});

test('a stop to a charger busy with another client: tried again every 250 ms, within 3 s', async () => {
  const { app, fire, stop, dev, advance } = await setup({ config: CFG });
  try {
    app.clearTimer();
    dev.down = true;
    const ack = fire(R.STOP, 1);
    await advance(900, 10);
    assert.equal(dev.ifStart, 1);
    const tries = dev.refused;
    assert.ok(tries >= 3, `${tries} tries in 900 ms`);
    dev.down = false;
    await advance(600, 10);
    assert.equal(dev.ifStart, 0, 'written as soon as the charger accepts the connection');
    await advance(5 * SECOND, 50);
    ok(await ack);
  } finally {
    stop();
  }
});

test('the current set is written again within a third of the fallback timeout: the fallback never comes', async () => {
  const { gladys, app, press, stop, dev, advance } = await setup({
    config: { ...ALLOW, poll_interval: 600 },
  });
  try {
    dev.setHolding(1004, 30, 'u32');
    ok(await press(R.SET_CURRENT, '10'));
    await advance(30 * SECOND, 100);
    assert.equal(app.keepAlive, 10 * SECOND, 'a third of 30 s');
    assert.match(gladys.fake.connectionStatus.message.fr, /réécrit la limite de courant 10 A/);
    const writes = dev.limitWrites().length;
    for (let i = 0; i < 60; i += 1) {
      await advance(5 * SECOND, 100);
      assert.equal(dev.fallbackActive(), false, `fallback at ${i * 5} s`);
    }
    assert.ok(dev.limitWrites().length - writes >= 25, `${dev.limitWrites().length - writes}`);
    assert.ok(dev.limitWrites().every((w) => w.value === 10));
    assert.equal(dev.maxOpen, 1);
  } finally {
    stop();
  }
});

test('the rewriting ends: option off, limit set elsewhere, ceiling lowered, restart; then the fallback', async () => {
  const store = memoryStore();
  const { app, press, stop, dev, advance, state } = await setup({ config: ALLOW, store });
  try {
    dev.setHolding(1004, 30, 'u32');
    ok(await press(R.SET_CURRENT, '10'));
    assert.ok(app.heartbeat);
    await app.configUpdated(CFG);
    assert.equal(app.heartbeat, undefined, 'option off');
    const writes = dev.limitWrites().length;
    await until(() => dev.fallbackActive(), advance, SECOND, 120);
    assert.equal(dev.limitWrites().length, writes, 'never written without the option');
    await advance(31 * SECOND, 100);
    assert.equal(state(R.FALLBACK).state, 1, 'the fallback is shown');
    await app.configUpdated(ALLOW);
    ok(await press(R.SET_CURRENT, '12'));
    // Another limit set elsewhere (the NexBlue app), the fallback not active.
    dev.setHolding(1000, 14);
    await advance(31 * SECOND, 100);
    assert.equal(app.heartbeat, undefined, 'set elsewhere');
    assert.equal(dev.float(1000), 14, 'never written over');
    ok(await press(R.SET_CURRENT, '12'));
    await app.configUpdated({ ...ALLOW, max_current: 10 });
    assert.equal(app.heartbeat, undefined, 'ceiling lowered below it');
    ok(await press(R.SET_CURRENT, '9'));
    assert.equal(store.data.heartbeat, undefined, 'never kept in /data');
  } finally {
    stop();
  }
});

test('the rewriting: a charger down is tried again every 5 s; a stop never undone by it', async () => {
  const { app, press, stop, dev, advance } = await setup({
    config: { ...ALLOW, poll_interval: 600 },
  });
  try {
    ok(await press(R.SET_CURRENT, '10'));
    dev.down = true;
    await advance(30 * SECOND, 100);
    const tries = dev.connections;
    await advance(30 * SECOND, 100);
    assert.ok(dev.connections - tries >= 5, `${dev.connections - tries} tries in 30 s`);
    dev.down = false;
    ok(await press(R.STOP, 1));
    await advance(5 * MINUTE, 500);
    assert.ok(app.heartbeat, 'the limit is still kept');
    assert.equal(dev.ifStart, 0, 'the rewriting of the limit never starts the charge');
  } finally {
    stop();
  }
});

test('the option is checked again right before the write', async () => {
  const { app, fire, stop, dev, advance } = await setup({ config: ALLOW });
  try {
    dev.delay = 300;
    const ack = fire(R.SET_CURRENT, '10');
    await advance(400, 10);
    await app.configUpdated(CFG);
    await advance(5 * SECOND, 50);
    refused(await ack, /désactivés|configuration a changé/);
    assert.equal(dev.writes().length, 0, 'nothing written after the option was turned off');
  } finally {
    stop();
  }
});

test('a write acknowledged but not applied: "sent, without confirmation", never success', async () => {
  const { press, stop, dev } = await setup({ config: ALLOW });
  try {
    dev.ignoreWrites = true;
    refused(await press(R.SET_CURRENT, '10'), /Envoyée, sans confirmation/);
    dev.holding.set(1006, 0);
    refused(await press(R.START, 1), /Envoyée, sans confirmation/);
    dev.ignoreWrites = false;
    dev.down = true;
    refused(await press(R.SET_CURRENT, '12'), /Rien envoyé/);
    dev.down = false;
    dev.badEcho = true;
    refused(await press(R.SET_CURRENT, '11'), /sans confirmation/);
  } finally {
    stop();
  }
});

test('a read begun before a command left is never applied', async () => {
  const { app, gladys, fire, stop, dev, advance } = await setup({ config: ALLOW });
  try {
    dev.delay = 200;
    app.clearTimer();
    app.lastAttemptAt = -Infinity;
    const reading = app.tick();
    await advance(100, 10);
    const ack = fire(R.SET_CURRENT, '9');
    await advance(10 * SECOND, 50);
    ok(await ack);
    await reading;
    const limits = gladys.fake.states
      .filter((s) => s.device_feature_external_id === feature(R.CURRENT_LIMIT))
      .map((s) => s.state);
    assert.equal(limits.at(-1), 9, 'never the limit of before published after the command');
  } finally {
    stop();
  }
});

test('the configuration cannot be read in `connected`: tried again forever, then the charger is read', async () => {
  const { gladys, stop, advance, dev } = await setup({ getConfigFails: 3, create: false });
  try {
    assert.equal(gladys.fake.connectionStatus.connected, false);
    assert.match(gladys.fake.connectionStatus.message.fr, /configuration n’a pas pu être lue/);
    assert.equal(dev.connections, 0);
    await advance(2 * MINUTE, 100);
    assert.equal(gladys.fake.connectionStatus.connected, true);
    assert.ok(dev.connections > 0);
  } finally {
    stop();
  }
});

test('the energy index: never 0, a drop or a jump held (status), accepted in two presses only', async () => {
  const store = memoryStore();
  const { gladys, app, stop, dev, advance, state } = await setup({ store });
  try {
    const published = () =>
      gladys.fake.states
        .filter((s) => s.device_feature_external_id === feature(R.ENERGY_INDEX))
        .map((s) => s.state);
    assert.equal(state(R.ENERGY_INDEX).state, 1234.567);
    dev.setInput(130, 0, 'u64');
    await advance(31 * SECOND, 100);
    assert.ok(!published().includes(0));
    dev.setInput(130, 10000, 'u64');
    await advance(31 * SECOND, 100);
    assert.ok(!published().includes(10));
    assert.match(gladys.fake.connectionStatus.message.fr, /baissé de 1234\.567 kWh à 10 kWh/);
    assert.equal(store.data.counters.guards[R.ENERGY_INDEX].held.to, 10);
    await advance(10 * MINUTE, 500);
    assert.ok(!published().includes(10), 'held, whatever the time');
    assert.match((await app.acceptIndex()).fr, /1234\.567 kWh → 10 kWh/);
    assert.match((await app.acceptIndex()).fr, /Retenu/, 'a double click is not a confirmation');
    await advance(5 * SECOND, 100);
    assert.match((await app.acceptIndex()).fr, /Index accepté/);
    await advance(31 * SECOND, 100);
    assert.equal(state(R.ENERGY_INDEX).state, 10);
    dev.setInput(130, 9_000_000, 'u64');
    await advance(31 * SECOND, 100);
    assert.ok(!published().includes(9000));
    assert.match(gladys.fake.connectionStatus.message.fr, /sauté de 10 kWh à 9000 kWh/);
  } finally {
    stop();
  }
});

test('never read sooner than the interval: button, scan, reconnection, restart', async () => {
  const clock = testClock({ start: NOW });
  const store = memoryStore();
  const first = await setup({ clock, store });
  try {
    assert.equal(identityReads(first.dev), 1);
    const answer = await first.app.testConnection();
    assert.match(answer.fr, /Prochaine lecture de la borne dans/);
    await first.gladys.fake.scanRequest();
    await first.app.connected({ host: HOST });
    await first.advance(20 * SECOND, 100);
    assert.equal(identityReads(first.dev), 1);
    await first.advance(15 * SECOND, 100);
    assert.equal(identityReads(first.dev), 2);
  } finally {
    first.stop();
  }
  const second = await setup({ clock, store });
  try {
    assert.equal(second.dev.reads().length, 0);
    await second.advance(MINUTE + 31 * SECOND, 100);
    assert.ok(second.dev.reads().length > 0);
  } finally {
    second.stop();
  }
});

test('/data unreadable is never overwritten; a failed save never blocks the stop nor the start', async () => {
  const store = memoryStore(
    { identity: { ...TARGET, serial: 'KEPT0001', model: MODEL } },
    { unreadable: true },
  );
  const { app, press, stop, dev } = await setup({ store, config: ALLOW });
  try {
    ok(await press(R.STOP, 1));
    assert.equal(store.saves, 0);
    assert.equal(store.data.identity.serial, 'KEPT0001', 'never overwritten');
    assert.equal(dev.ifStart, 0);
    assert.equal(app.memoryUnreadable, true);
  } finally {
    stop();
  }
  const failing = memoryStore(null, { failSave: true });
  const again = await setup({ store: failing, config: ALLOW });
  try {
    ok(await again.press(R.STOP, 1));
    assert.equal(again.dev.ifStart, 0);
    ok(await again.press(R.START, 1));
    assert.equal(again.dev.ifStart, 1);
  } finally {
    again.stop();
  }
});

test('a scene setting five currents on a slow charger: in order, the last one wins, one connection', async () => {
  const { fire, stop, dev, advance } = await setup({ config: ALLOW });
  try {
    dev.delay = 150;
    const acks = ['8', '9', '10', '11', '12'].map((v) => fire(R.SET_CURRENT, v));
    await advance(20 * SECOND, 50);
    for (const ack of acks) {
      const a = await ack;
      assert.ok(a.success || /attente|sans confirmation/.test(String(a.error)), String(a.error));
    }
    assert.deepEqual(
      dev
        .limitWrites()
        .slice(0, 5)
        .map((w) => w.value),
      [8, 9, 10, 11, 12],
    );
    assert.equal(dev.float(1000), 12);
    assert.equal(dev.maxOpen, 1);
  } finally {
    stop();
  }
});

test('a device created: its recent values at once, never an old read', async () => {
  const { gladys, app, stop, advance } = await setup({ create: false });
  try {
    await advance(3 * MINUTE, 500);
    app.unit.readAt = app.mono() - 3 * MINUTE;
    const count = gladys.fake.states.length;
    await gladys.fake.deviceCreated(gladys.fake.discoveredDevices[0]);
    await advance(2 * SECOND, 100);
    assert.equal(gladys.fake.states.length, count);
  } finally {
    stop();
  }
});

test('an optional block refused never blocks the values; a firmware without it skips it', async () => {
  const { gladys, app, stop, dev, advance, state } = await setup();
  try {
    dev.exceptions.set(400, 4);
    dev.setInput(126, 7000);
    await advance(31 * SECOND, 100);
    assert.equal(state(R.POWER).state, 7000);
    assert.match(gladys.fake.connectionStatus.message.fr, /Non lu cette fois : alarms/);
    app.answered.delete('alarms');
    dev.exceptions.set(400, 2);
    await advance(31 * SECOND, 100);
    assert.ok(app.absent.has('alarms'));
    // An unknown state is never published (as 0 nor as a text).
    dev.input.set(100, 42);
    await advance(31 * SECOND, 100);
    assert.equal(state(R.STATUS).text, 'Charging');
  } finally {
    stop();
  }
});

test('the unit id: another one gets no answer; an invalid one reads nothing', async () => {
  const { gladys, app, stop, dev, advance } = await setup();
  try {
    // Not awaited: the first read of the new unit id waits for its answer on the virtual clock.
    const saving = app.configUpdated({ host: HOST, unit_id: 7 });
    await advance(10 * SECOND, 100);
    await saving;
    assert.equal(gladys.fake.connectionStatus.connected, false);
    assert.match(gladys.fake.connectionStatus.message.fr, /bon identifiant d’unité/);
    assert.equal(dev.log.at(-1).fc, 4);
  } finally {
    stop();
  }
  const bad = await setup({ config: { host: HOST, unit_id: 300 }, create: false });
  try {
    assert.equal(bad.dev.connections, 0);
    assert.match(bad.gladys.fake.connectionStatus.message.fr, /identifiant d’unité Modbus/);
    await bad.advance(MINUTE, 500);
    assert.equal(bad.dev.connections, 0);
  } finally {
    bad.stop();
  }
});

test('a firmware older than the documented minimum: the status says so', async () => {
  const clock = testClock({ start: NOW });
  const dev = fakeNexBlue({ timers: clock.timers, now: clock.monotonic });
  dev.setText(28, '03.09.10', 8);
  const { gladys, stop } = await setup({ clock, dev });
  try {
    assert.match(gladys.fake.connectionStatus.message.fr, /03\.09\.10 est antérieur au 03\.09\.88/);
  } finally {
    stop();
  }
});

test('a click ends the read under way at once (no request of it after the click)', async () => {
  const store = memoryStore();
  const { app, fire, stop, dev, advance } = await setup({ store });
  try {
    store.hang = new Promise(() => {});
    dev.delay = 40;
    app.clearTimer();
    app.lastAttemptAt = -Infinity;
    const reading = app.tick();
    await advance(60, 10);
    const before = dev.reads().length;
    fire(R.STOP, 1);
    await advance(150, 10);
    assert.equal(dev.reads().length, before, 'the read stopped at the click');
    await advance(5 * SECOND, 50);
    await reading;
    assert.equal(dev.ifStart, 0);
  } finally {
    stop();
  }
});

test('the stop is in /data before its first byte leaves', async () => {
  const store = memoryStore();
  const { fire, stop, dev, advance } = await setup({ store });
  try {
    const save = store.save.bind(store);
    let writesAtSave;
    store.save = async (data) => {
      if (data.stops?.length > 0 && writesAtSave === undefined) {
        writesAtSave = dev.stopWrites().length;
      }
      return save(data);
    };
    dev.ignoreWrites = true;
    fire(R.STOP, 1);
    await advance(5 * SECOND, 50);
    assert.equal(writesAtSave, 0, 'saved before the write');
    assert.ok(dev.stopWrites().length >= 1);
  } finally {
    stop();
  }
});

test('a command to another charger at the address is refused, nothing sent', async () => {
  const { press, stop, dev } = await setup({ config: ALLOW });
  try {
    dev.setText(16, 'OTHER0001', 12);
    refused(await press(R.SET_CURRENT, '10'), /Une autre borne/);
    dev.setText(16, '', 12);
    refused(await press(R.START, 1), /numéro de série/);
    assert.equal(dev.writes().length, 0);
    // The stop goes all the same (protective, whatever the identity).
    ok(await press(R.STOP, 1));
    assert.equal(dev.ifStart, 0);
  } finally {
    stop();
  }
});
