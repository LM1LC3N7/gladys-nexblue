// -----------------------------------------------------------------------------
// The Modbus PDUs of the NexBlue charger (pure): the read requests of the
// blocks, what their answers hold, the order of the multi-register values,
// and the two write requests. A decoder returns undefined when the answer has
// not the exact size asked: an unknown value is never a value. The write
// requests are checked here once more, whatever the caller asked: IF_START
// (1006) only 0 or 1 with function 6; the Current Limit (1000-1001) only 0 or
// a whole 6 A to 32 A, as a FLOAT32 in the order found, with function 16.
// -----------------------------------------------------------------------------

import { CURRENT, FC, IF_START, MAX_READ, ORDERS, REG } from '../constants.js';

/** The read request of a block (its function, 3 or 4). */
export function readRequest(block) {
  const { address, count, fc } = block;
  if (!Number.isInteger(count) || count < 1 || count > MAX_READ) {
    throw new RangeError(`block ${block.key}: ${count} registers`);
  }
  if (fc !== FC.READ_HOLDING && fc !== FC.READ_INPUT) {
    throw new RangeError(`block ${block.key}: function ${fc}`);
  }
  const pdu = Buffer.alloc(5);
  pdu[0] = fc;
  pdu.writeUInt16BE(address, 1);
  pdu.writeUInt16BE(count, 3);
  return pdu;
}

/** The words of a read answer, or undefined when it is not exactly what was asked. */
export function parseRead(block, pdu) {
  const { count, fc } = block;
  if (!Buffer.isBuffer(pdu) || pdu.length < 2 || pdu[0] !== fc) return undefined;
  const bytes = pdu[1];
  if (bytes !== count * 2 || pdu.length !== 2 + bytes) return undefined;
  const words = [];
  for (let i = 0; i < count; i += 1) words.push(pdu.readUInt16BE(2 + i * 2));
  return words;
}

/** Registers a point spans: `ascii<n>` n registers, 64-bit 4, 32-bit and raw2 2, others 1. */
export function sizeOf(type) {
  const ascii = /^ascii(\d+)$/.exec(type);
  if (ascii) return Number(ascii[1]);
  if (type.endsWith('64')) return 4;
  return type.endsWith('32') || type === 'raw2' ? 2 : 1;
}

/** Printable ASCII of registers (first byte first), padding at the end dropped. */
export function stringOf(words) {
  const bytes = [];
  for (const w of words) bytes.push((w >> 8) & 0xff, w & 0xff);
  let end = bytes.length;
  // Padding at the end: NUL, space or 0xFF (an erased register).
  while (end > 0 && [0, 0x20, 0xff].includes(bytes[end - 1])) end -= 1;
  let start = 0;
  while (start < end && [0, 0x20].includes(bytes[start])) start += 1;
  const text = bytes.slice(start, end);
  // A byte that is not printable ASCII: not a text (never shown, never kept).
  if (text.some((b) => b < 0x20 || b > 0x7e)) return undefined;
  const value = String.fromCharCode(...text).trim();
  return value === '' ? undefined : value;
}

const isOrder = (order) => ORDERS.includes(order);

/**
 * The big-endian bytes of `words` taken in `order`: 'ABCD' high word first,
 * 'CDAB' low word first, 'BADC' and 'DCBA' the same with the two bytes of
 * each register swapped.
 */
export function bytesOf(words, order) {
  const lowFirst = order === 'CDAB' || order === 'DCBA';
  const swapped = order === 'BADC' || order === 'DCBA';
  const list = lowFirst ? [...words].reverse() : words;
  const buf = Buffer.alloc(list.length * 2);
  list.forEach((w, i) => {
    const v = swapped ? ((w & 0xff) << 8) | ((w >> 8) & 0xff) : w;
    buf.writeUInt16BE(v, i * 2);
  });
  return buf;
}

/** The registers of big-endian `bytes` in `order` (the inverse of bytesOf). */
export function wordsOf(bytes, order) {
  const lowFirst = order === 'CDAB' || order === 'DCBA';
  const swapped = order === 'BADC' || order === 'DCBA';
  const words = [];
  for (let i = 0; i < bytes.length; i += 2) {
    const w = bytes.readUInt16BE(i);
    words.push(swapped ? ((w & 0xff) << 8) | ((w >> 8) & 0xff) : w);
  }
  return lowFirst ? words.reverse() : words;
}

/** Whether `value` is a date YYYYMMDD from 2020 to 2099. */
function isDate(value) {
  const year = Math.floor(value / 10_000);
  const month = Math.floor(value / 100) % 100;
  const day = value % 100;
  return year >= 2020 && year <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

/**
 * The order of the multi-register values from the Date register (two words,
 * YYYYMMDD): the only order that gives a date, else undefined (a clock not
 * set, 0, or two orders that both give one).
 */
export function detectOrder(dateWords) {
  if (!Array.isArray(dateWords) || dateWords.length !== 2) return undefined;
  const found = ORDERS.filter((order) => isDate(bytesOf(dateWords, order).readUInt32BE(0)));
  return found.length === 1 ? found[0] : undefined;
}

/** One point of a block from its words; multi-register numbers only with a known order. */
function pointValue(type, words, order) {
  if (type.startsWith('ascii')) return stringOf(words);
  switch (type) {
    case 'u16':
      return words[0];
    case 'raw2':
      return [...words];
    case 'u32':
      return isOrder(order) ? bytesOf(words, order).readUInt32BE(0) : undefined;
    case 'f32': {
      if (!isOrder(order)) return undefined;
      const value = bytesOf(words, order).readFloatBE(0);
      return Number.isFinite(value) ? value : undefined;
    }
    case 'u64': {
      if (!isOrder(order)) return undefined;
      const value = bytesOf(words, order).readBigUInt64BE(0);
      return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
    }
    default:
      return undefined;
  }
}

/** The raw values of a block, by key; only those decodable (`order`: of the multi-register values). */
export function decodeBlock(block, words, order) {
  const values = {};
  if (!Array.isArray(words) || words.length !== block.count) return values;
  for (const [address, type, key] of block.points) {
    const at = address - block.address;
    const n = sizeOf(type);
    if (at < 0 || at + n > words.length) continue;
    const slice = words.slice(at, at + n);
    if (!slice.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff)) continue;
    const value = pointValue(type, slice, order);
    if (value !== undefined) values[key] = value;
  }
  return values;
}

/** Whether `value` is a current Gladys may ever write: 0, or a whole 6 A to 32 A. */
export const writableCurrent = (value) =>
  value === 0 || (Number.isInteger(value) && value >= CURRENT.min && value <= CURRENT.max);

/** The write request (function 6) of IF_START: 0 (stop) or 1 (start) only. */
export function startRequest(value) {
  if (value !== IF_START.STOP && value !== IF_START.START) {
    throw new RangeError(`Not a value Gladys writes: ${REG.IF_START}=${value}`);
  }
  const pdu = Buffer.alloc(5);
  pdu[0] = FC.WRITE_SINGLE;
  pdu.writeUInt16BE(REG.IF_START, 1);
  pdu.writeUInt16BE(value, 3);
  return pdu;
}

/**
 * The write request (function 16) of the Current Limit: a FLOAT32 in `order`
 * over registers 1000-1001. Throws on any other value or an unknown order.
 */
export function currentRequest(amps, order) {
  if (!writableCurrent(amps) || !isOrder(order)) {
    throw new RangeError(`Not a value Gladys writes: ${REG.CURRENT_LIMIT}=${amps}`);
  }
  const bytes = Buffer.alloc(4);
  bytes.writeFloatBE(amps, 0);
  const words = wordsOf(bytes, order);
  const pdu = Buffer.alloc(10);
  pdu[0] = FC.WRITE_MULTIPLE;
  pdu.writeUInt16BE(REG.CURRENT_LIMIT, 1);
  pdu.writeUInt16BE(2, 3);
  pdu[5] = 4;
  pdu.writeUInt16BE(words[0], 6);
  pdu.writeUInt16BE(words[1], 8);
  return pdu;
}

/**
 * Whether `answer` acknowledges `request`: a write single is answered by the
 * very same PDU; a write multiple by its function, address and count.
 */
export function isWriteEcho(request, answer) {
  if (!Buffer.isBuffer(request) || !Buffer.isBuffer(answer)) return false;
  if (request[0] === FC.WRITE_SINGLE) {
    return answer.length === 5 && answer.equals(request);
  }
  if (request[0] === FC.WRITE_MULTIPLE) {
    return answer.length === 5 && answer.equals(request.subarray(0, 5));
  }
  return false;
}
