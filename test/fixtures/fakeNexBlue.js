// -----------------------------------------------------------------------------
// A fake NexBlue charger behind the injected `connect` (no network), on the
// timers of the test clock: Modbus TCP framing (MBAP), function 4 reads of
// the input registers, function 3 reads of the holding registers, function 6
// writes of IF_START (1006) and function 16 writes of the Current Limit
// (1000-1001, FLOAT32). Built from the manufacturer's page "NexBlue Modbus
// Documentation": a read must be one of the BLOCKS (same function, start and
// count) else exception 2; IF_START takes 0 or 1 (exception 3 otherwise; under
// OCPP control, exception 1); the Current Limit takes 0 to 32 A (exception 3
// otherwise). Multi-register values in `order` (CDAB by default: the page
// contradicts itself). The Fallback Timeout runs from the last Current Limit
// write: past it, the Waiting bitset shows bit 6 and the limit applied is the
// Fallback Limit. It counts the connections open at once (the integration
// must never open a second one). Values made up, never from a real charger.
// -----------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import { BLOCKS } from '../../src/constants.js';
import { bytesOf, wordsOf } from '../../src/modbus/protocol.js';

export const HOST = '192.168.1.60';
export const NOW = Date.UTC(2026, 11, 3, 10, 0, 0);
export const SERIAL = 'NB2401AB1234';
export const MODEL = 'Edge 2';
export const UNIT = 200;

export const stringWords = (text, count) => {
  const bytes = Buffer.alloc(count * 2);
  bytes.write(text, 'latin1');
  return Array.from({ length: count }, (_, i) => bytes.readUInt16BE(i * 2));
};

const numberWords = (value, kind, order) => {
  const size = kind === 'u64' ? 8 : 4;
  const buf = Buffer.alloc(size);
  if (kind === 'f32') buf.writeFloatBE(value, 0);
  else if (kind === 'u32') buf.writeUInt32BE(value, 0);
  else buf.writeBigUInt64BE(BigInt(value), 0);
  return wordsOf(buf, order);
};

class FakeSocket extends EventEmitter {
  constructor(dev) {
    super();
    this.dev = dev;
    this.destroyed = false;
    this.remoteAddress = dev.address;
  }

  write(bytes) {
    if (this.destroyed) throw new Error('write after destroy');
    this.dev.handle(this, Buffer.from(bytes));
    return true;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.closeTimer) this.dev.timers.clearTimeout(this.closeTimer);
    setImmediate(() => {
      this.dev.open.delete(this);
      this.emit('close');
    });
  }

  end() {
    if (this.destroyed || this.ended) return;
    this.ended = true;
    this.closeTimer = this.dev.timers.setTimeout(() => this.destroy(), this.dev.closeDelay);
  }

  setNoDelay() {}
}

/**
 * `now`: the clock the Fallback Timeout runs on (the test clock's monotonic
 * time). A charger charging a car at 16 A on three phases, IF_START 1, limit
 * 16 A, fallback 6 A after 300 s.
 */
export function fakeNexBlue({ timers, now = () => 0, unitId = UNIT, order = 'CDAB' } = {}) {
  const input = new Map();
  const holding = new Map();
  const dev = {
    input,
    holding,
    unitId,
    order,
    now,
    open: new Set(),
    maxOpen: 0,
    /** Every request: { fc, address, count?, value? }. */
    log: [],
    connections: 0,
    refused: 0,
    down: false,
    connectDelay: 5,
    delay: 10,
    closeDelay: 0,
    /** Under OCPP control: IF_START writes refused (exception 1). */
    ocpp: false,
    /** Addresses (start of a request) that never answer, or answer an exception. */
    silent: new Set(),
    exceptions: new Map(),
    writeExceptions: new Map(),
    readExceptions: new Map(),
    /** Writes acknowledged but not applied, or applied after `applyDelay` ms. */
    ignoreWrites: false,
    applyDelay: 0,
    badEcho: false,
    closeOnRequest: 0,
    timers,
    singleClient: false,
    address: undefined,
    /** The last Current Limit write (on `now`), undefined: never written. */
    lastLimitWrite: undefined,
    setText(address, text, count) {
      stringWords(text, count).forEach((w, i) => input.set(address + i, w));
    },
    setNumber(map, address, value, kind = 'f32') {
      numberWords(value, kind, dev.order).forEach((w, i) => map.set(address + i, w));
    },
    setInput(address, value, kind = 'f32') {
      if (kind === 'u16') input.set(address, value);
      else dev.setNumber(input, address, value, kind);
    },
    setHolding(address, value, kind = 'f32') {
      if (kind === 'u16') holding.set(address, value);
      else dev.setNumber(holding, address, value, kind);
    },
    /** A number of the holding registers, read in the order of the charger. */
    float(address) {
      return bytesOf([holding.get(address), holding.get(address + 1)], dev.order).readFloatBE(0);
    },
    get ifStart() {
      return holding.get(1006);
    },
    fallbackActive() {
      const timeout =
        bytesOf([holding.get(1004), holding.get(1005)], dev.order).readUInt32BE(0) * 1000;
      return dev.lastLimitWrite !== undefined && dev.now() - dev.lastLimitWrite > timeout;
    },
    apply(fn) {
      if (dev.ignoreWrites) return;
      if (dev.applyDelay > 0) timers.setTimeout(fn, dev.applyDelay);
      else fn();
    },
    words(map, address, count) {
      const out = [];
      for (let i = 0; i < count; i += 1) out.push(map.get(address + i) ?? 0);
      if (map === input && address === 400) {
        // The Waiting bitset shows the fallback at read time.
        out[2] = (out[2] & ~(1 << 6)) | (dev.fallbackActive() ? 1 << 6 : 0);
      }
      return out;
    },
    handle(socket, frame) {
      const tid = frame.readUInt16BE(0);
      const uid = frame[6];
      const pdu = frame.subarray(7);
      const fc = pdu[0];
      const address = pdu.readUInt16BE(1);
      let entry;
      if (fc === 3 || fc === 4) entry = { fc, address, count: pdu.readUInt16BE(3) };
      else if (fc === 6) entry = { fc, address, value: pdu.readUInt16BE(3) };
      else if (fc === 16) {
        const words = [pdu.readUInt16BE(6), pdu.readUInt16BE(8)];
        entry = {
          fc,
          address,
          count: pdu.readUInt16BE(3),
          value: bytesOf(words, dev.order).readFloatBE(0),
          words,
        };
      } else entry = { fc, address };
      dev.log.push(entry);
      if (dev.closeOnRequest > 0) {
        dev.closeOnRequest -= 1;
        socket.destroy();
        return;
      }
      if (uid !== dev.unitId) return;
      if (dev.silent.has(address)) return;
      timers.setTimeout(() => {
        if (socket.destroyed) return;
        let answer;
        const read = fc === 3 || fc === 4;
        const exception =
          dev.exceptions.get(address) ??
          (read ? dev.readExceptions.get(address) : dev.writeExceptions.get(address));
        if (exception) {
          answer = Buffer.from([fc | 0x80, exception]);
        } else if (read) {
          const ok = BLOCKS.some(
            (b) => b.fc === fc && b.address === address && b.count === entry.count,
          );
          if (!ok) {
            answer = Buffer.from([fc | 0x80, 2]);
          } else {
            const words = dev.words(fc === 4 ? input : holding, address, entry.count);
            answer = Buffer.alloc(2 + entry.count * 2);
            answer[0] = fc;
            answer[1] = entry.count * 2;
            words.forEach((w, i) => answer.writeUInt16BE(w, 2 + i * 2));
          }
        } else if (fc === 6) {
          if (address !== 1006) {
            answer = Buffer.from([fc | 0x80, 2]);
          } else if (dev.ocpp) {
            answer = Buffer.from([fc | 0x80, 1]);
          } else if (entry.value > 1) {
            answer = Buffer.from([fc | 0x80, 3]);
          } else {
            dev.apply(() => {
              holding.set(1006, entry.value);
              const state = input.get(100);
              if (entry.value === 0 && state === 2) input.set(100, 3);
              if (entry.value === 1 && state === 3) input.set(100, 2);
            });
            answer = Buffer.from(pdu.subarray(0, 5));
            if (dev.badEcho) answer[4] ^= 1;
          }
        } else if (fc === 16) {
          if (address !== 1000 || entry.count !== 2 || pdu[5] !== 4) {
            answer = Buffer.from([fc | 0x80, 2]);
          } else if (!(entry.value >= 0 && entry.value <= 32)) {
            answer = Buffer.from([fc | 0x80, 3]);
          } else {
            dev.lastLimitWrite = dev.now();
            dev.apply(() => {
              holding.set(1000, entry.words[0]);
              holding.set(1001, entry.words[1]);
            });
            answer = Buffer.from(pdu.subarray(0, 5));
            if (dev.badEcho) answer[4] ^= 1;
          }
        } else {
          answer = Buffer.from([fc | 0x80, 1]);
        }
        const out = Buffer.alloc(7 + answer.length);
        out.writeUInt16BE(tid, 0);
        out.writeUInt16BE(0, 2);
        out.writeUInt16BE(answer.length + 1, 4);
        out[6] = uid;
        answer.copy(out, 7);
        socket.emit('data', out);
      }, dev.delay);
    },
    connect() {
      const socket = new FakeSocket(dev);
      dev.connections += 1;
      timers.setTimeout(() => {
        if (socket.destroyed) return;
        if (dev.down || (dev.singleClient && dev.open.size > 0)) {
          dev.refused += 1;
          socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
          return;
        }
        dev.open.add(socket);
        dev.maxOpen = Math.max(dev.maxOpen, dev.open.size);
        socket.emit('connect');
      }, dev.connectDelay);
      return socket;
    },
    writes: () => dev.log.filter((r) => r.fc === 6 || r.fc === 16),
    stopWrites: () => dev.log.filter((r) => r.fc === 6 && r.value === 0),
    startWrites: () => dev.log.filter((r) => r.fc === 6 && r.value === 1),
    limitWrites: () => dev.log.filter((r) => r.fc === 16),
    reads: () => dev.log.filter((r) => r.fc === 3 || r.fc === 4),
  };
  // Identity.
  dev.setText(0, 'NexBlue', 8);
  dev.setText(8, MODEL, 8);
  dev.setText(16, SERIAL, 12);
  dev.setText(28, '03.09.90', 8);
  input.set(36, 0x0100);
  input.set(37, 1);
  dev.setInput(38, 20261203, 'u32');
  dev.setInput(40, 100000, 'u32');
  // State and meter.
  input.set(100, 2); // Charging
  for (const [i, a] of [102, 104, 106].entries()) dev.setInput(a, 16 - i * 0.1);
  for (const [i, a] of [108, 110, 112].entries()) dev.setInput(a, 230 + i);
  for (const a of [120, 122, 124]) dev.setInput(a, 3680);
  dev.setInput(126, 11040);
  dev.setInput(128, 5.432);
  dev.setInput(130, 1234567, 'u64');
  dev.setInput(134, 6);
  dev.setInput(136, 32);
  input.set(400, 0);
  input.set(401, 0);
  input.set(402, 0);
  // Control.
  dev.setHolding(1000, 16);
  dev.setHolding(1002, 6);
  dev.setHolding(1004, 300, 'u32');
  holding.set(1006, 1);
  dev.connectFn = () => dev.connect();
  return dev;
}
