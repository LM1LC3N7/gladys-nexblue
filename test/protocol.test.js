// -----------------------------------------------------------------------------
// The Modbus PDUs (pure): the blocks are runs of documented registers, the
// answers are taken only at their exact size, the order of the multi-register
// values is found from the Date, the writes are IF_START (0 or 1, function 6)
// and the Current Limit (0 or 6 A to 32 A, FLOAT32, function 16), nothing else.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCKS, FC, MAX_READ, ORDERS, blockOf } from '../src/constants.js';
import {
  bytesOf,
  currentRequest,
  decodeBlock,
  detectOrder,
  isWriteEcho,
  parseRead,
  readRequest,
  sizeOf,
  startRequest,
  stringOf,
  wordsOf,
  writableCurrent,
} from '../src/modbus/protocol.js';

/** The registers of the manufacturer's page: [function, start, count]. */
const DOCUMENTED = [
  [FC.READ_INPUT, 0, 42], // brand .. time (0-41)
  [FC.READ_INPUT, 100, 1], // Chargepoint State
  [FC.READ_INPUT, 102, 36], // currents .. Max Charging Current (102-137)
  [FC.READ_INPUT, 400, 3], // error, warning, waiting bitsets
  [FC.READ_HOLDING, 1000, 8], // Current Limit .. Runtime Phase Mode
];
const documented = new Set(
  DOCUMENTED.flatMap(([fc, a, n]) => Array.from({ length: n }, (_, i) => `${fc}:${a + i}`)),
);

test('every block is a run of documented registers of its function, within one read', () => {
  for (const block of BLOCKS) {
    assert.ok(block.count >= 1 && block.count <= MAX_READ, block.key);
    for (let a = block.address; a < block.address + block.count; a += 1) {
      assert.ok(documented.has(`${block.fc}:${a}`), `${block.key}: register ${a} not documented`);
    }
    for (const [address, type] of block.points) {
      assert.ok(address >= block.address);
      assert.ok(address + sizeOf(type) <= block.address + block.count, `${block.key} ${address}`);
      // 32-bit and 64-bit values start at an even address (the page).
      if (sizeOf(type) >= 2 && !type.startsWith('ascii')) assert.equal(address % 2, 0, address);
    }
  }
  assert.equal(blockOf('control').fc, FC.READ_HOLDING);
  assert.equal(blockOf('identity').fc, FC.READ_INPUT);
});

test('a read answer is taken at its exact size and function only', () => {
  const block = blockOf('alarms');
  assert.deepEqual([...readRequest(block)], [4, 0x01, 0x90, 0, 3]);
  assert.deepEqual(parseRead(block, Buffer.from([4, 6, 0, 1, 0, 0, 0, 64])), [1, 0, 64]);
  assert.equal(parseRead(block, Buffer.from([4, 4, 0, 1, 0, 0])), undefined);
  assert.equal(parseRead(block, Buffer.from([4, 6, 0, 1, 0, 0, 0, 64, 0])), undefined);
  assert.equal(parseRead(block, Buffer.from([3, 6, 0, 1, 0, 0, 0, 64])), undefined);
  assert.deepEqual([...readRequest(blockOf('control'))], [3, 0x03, 0xe8, 0, 7]);
  assert.throws(() => readRequest({ key: 'x', fc: 4, address: 0, count: 126 }));
  assert.throws(() => readRequest({ key: 'x', fc: 6, address: 0, count: 1 }));
});

test('the order: found from the Date only when exactly one order gives a date', () => {
  const date = Buffer.alloc(4);
  date.writeUInt32BE(20251202, 0);
  for (const order of ORDERS) {
    const words = wordsOf(date, order);
    assert.equal(detectOrder(words), order, order);
    assert.deepEqual([...bytesOf(words, order)], [...date], `${order} round trip`);
  }
  assert.equal(detectOrder([0, 0]), undefined, 'a clock not set');
  assert.equal(detectOrder([0xffff, 0xffff]), undefined);
  assert.equal(detectOrder([1]), undefined);
  assert.equal(detectOrder(undefined), undefined);
});

test('decoding: FLOAT32, UINT32 and UINT64 in the order found, never without one', () => {
  const meter = blockOf('meter');
  const words = new Array(36).fill(0);
  const put = (address, buf) => {
    wordsOf(buf, 'CDAB').forEach((w, i) => (words[address - 102 + i] = w));
  };
  const f = Buffer.alloc(4);
  f.writeFloatBE(11040, 0);
  put(126, f);
  const u = Buffer.alloc(8);
  u.writeBigUInt64BE(1234567n, 0);
  put(130, u);
  const v = decodeBlock(meter, words, 'CDAB');
  assert.equal(v.powerTotal, 11040);
  assert.equal(v.energyTotal, 1234567);
  assert.equal(v.currentL1, 0);
  assert.deepEqual(decodeBlock(meter, words, undefined), {}, 'no order: no number');
  assert.notEqual(decodeBlock(meter, words, 'ABCD').powerTotal, 11040, 'the order matters');
  assert.deepEqual(decodeBlock(meter, [1, 2], 'CDAB'), {}, 'a wrong size decodes nothing');
  // A NaN is not a value.
  const nan = Buffer.alloc(4);
  nan.writeFloatBE(Number.NaN, 0);
  put(126, nan);
  assert.equal(decodeBlock(meter, words, 'CDAB').powerTotal, undefined);
  assert.equal(stringOf([0x4e65, 0x7842, 0x6c75, 0x6500, 0xffff]), 'NexBlue');
  assert.equal(stringOf([0x4101]), undefined, 'a control byte is not a text');
  const control = decodeBlock(blockOf('control'), [0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(control, { ifStart: 1 }, 'IF_START needs no order');
});

test('the writes: IF_START 0 or 1, the Current Limit 0 or 6 A to 32 A, nothing else', () => {
  assert.deepEqual([...startRequest(0)], [6, 0x03, 0xee, 0, 0]);
  assert.deepEqual([...startRequest(1)], [6, 0x03, 0xee, 0, 1]);
  for (const value of [2, -1, '1', 0.5, undefined]) {
    assert.throws(() => startRequest(value), RangeError, String(value));
  }
  const request = currentRequest(16, 'ABCD');
  assert.deepEqual([...request], [16, 0x03, 0xe8, 0, 2, 4, 0x41, 0x80, 0, 0]);
  assert.deepEqual([...currentRequest(16, 'CDAB')].slice(6), [0, 0, 0x41, 0x80]);
  assert.deepEqual([...currentRequest(16, 'DCBA')].slice(6), [0, 0, 0x80, 0x41]);
  for (const amps of [5, 33, 6.5, -1, '10', Number.NaN]) {
    assert.throws(() => currentRequest(amps, 'ABCD'), RangeError, String(amps));
  }
  assert.throws(() => currentRequest(10, undefined), RangeError, 'never without an order');
  assert.equal(writableCurrent(0), true);
  assert.equal(writableCurrent(32), true);
  assert.equal(writableCurrent(33), false);
  assert.equal(writableCurrent(1), false);
  assert.equal(isWriteEcho(request, request.subarray(0, 5)), true);
  assert.equal(isWriteEcho(request, Buffer.from([16, 0x03, 0xe8, 0, 1])), false);
  const stop = startRequest(0);
  assert.equal(isWriteEcho(stop, Buffer.from(stop)), true);
  assert.equal(isWriteEcho(stop, startRequest(1)), false);
  assert.equal(isWriteEcho(stop, undefined), false);
});

test('a Date that two orders read as a date gives no order (never a guess)', () => {
  // 2079-05-29 written ABCD: another order also reads a date of 2020-2099.
  const words = [317, 15617];
  const dates = ORDERS.filter((order) => {
    const v = bytesOf(words, order).readUInt32BE(0);
    const y = Math.floor(v / 10_000);
    const m = Math.floor(v / 100) % 100;
    const d = v % 100;
    return y >= 2020 && y <= 2099 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
  });
  assert.ok(dates.length >= 2, dates.join());
  assert.equal(detectOrder(words), undefined);
});
