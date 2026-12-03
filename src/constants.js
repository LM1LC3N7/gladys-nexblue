// -----------------------------------------------------------------------------
// NexBlue constants: the Modbus TCP map, manifest keys, feature roles, limits
// and timings.
//
// The NexBlue chargers (Edge 2, Edge Max, Point 2 from firmware 03.09.88;
// Delta, Delta Max from firmware 03.08.59) answer Modbus TCP on port 502 once
// "Modbus TCP" is turned on in the NexBlue app, unit id 200 by default (1 to
// 247), without authentication. Every register below is in the manufacturer's
// page "NexBlue Modbus Documentation" (nexblue.com/pages/nexblue-modbus-
// technical-doc, read 2026-12-03; "all rights reserved": only the protocol is
// spoken here, nothing of the page is copied). Only these requests are sent:
//   - read input registers (function 4) and holding registers (function 3)
//     of the blocks below, each one a run of documented registers;
//   - write single register (function 6) at 1006 (IF_START: 0 stops the
//     charge, 1 starts it);
//   - write multiple registers (function 16) at 1000-1001 (Current Limit,
//     FLOAT32, 0 or 6 A to 32 A; a FLOAT32 needs two registers: function 6,
//     named by the page for "max current setting", cannot carry it).
//
// Data types: one register = big-endian. The page says the multi-register
// values are "full little-endian (DCBA)" and, elsewhere, big-endian: it
// contradicts itself. The order is found on the charger itself from its Date
// input register (38-39, UINT32, YYYYMMDD: one order only gives a real date;
// src/modbus/protocol.js detectOrder) and kept in /data; until known, no
// FLOAT32 nor UINT32 is read nor written (the stop, a UINT16, needs none).
// Strings: two characters per register, first byte first.
// -----------------------------------------------------------------------------

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

export const DEFAULT_PORT = 502;
/** The unit id (manufacturer's page: 200 by default, 1 to 247). */
export const UNIT = { min: 1, max: 247, default: 200 };
/** Seconds between two reads. */
export const POLL_INTERVAL = { min: 10, max: 3600, default: 30 };

/** Modbus function codes used (nothing else is ever sent). */
export const FC = {
  READ_HOLDING: 0x03,
  READ_INPUT: 0x04,
  WRITE_SINGLE: 0x06,
  WRITE_MULTIPLE: 0x10,
};

/** The MBAP header (7 bytes) and the largest frame Modbus TCP allows (260 bytes). */
export const MBAP_SIZE = 7;
export const MAX_FRAME = 260;

/** Modbus exception "illegal data address". */
export const ILLEGAL_DATA_ADDRESS = 2;
/** Exceptions after which the charger did not apply a write (illegal function, address, value). */
export const NOT_APPLIED_EXCEPTIONS = new Set([1, 2, 3]);

/** The registers written (holding registers). */
export const REG = {
  CURRENT_LIMIT: 1000,
  IF_START: 1006,
};

/** IF_START (1006): 0 stops the charge, 1 starts it. */
export const IF_START = { STOP: 0, START: 1 };

/** The four orders a multi-register value may come in (src/modbus/protocol.js). */
export const ORDERS = ['ABCD', 'CDAB', 'BADC', 'DCBA'];

/**
 * The blocks read, in this order: `[address, type, key]` points inside one
 * read of `count` registers from `address` with function `fc`. `core`: an
 * exception on it fails the read (the identity, the state and the meter). The
 * others are optional: one refused with "illegal data address" before it was
 * ever answered is not served by this firmware (not read again until a
 * restart); one that fails leaves its values unknown that time. The control
 * block comes right after the identity: the stop sees IF_START even when a
 * later block fails. Types: `ascii<n>` n registers, `u16`, `raw2` (two
 * registers kept as words: the Date, to find the order), `u32`, `f32`, `u64`
 * (in the order found).
 */
export const BLOCKS = [
  {
    key: 'identity',
    core: true,
    fc: FC.READ_INPUT,
    address: 0,
    count: 42,
    points: [
      [0, 'ascii8', 'brand'],
      [8, 'ascii8', 'model'],
      [16, 'ascii12', 'serial'],
      [28, 'ascii8', 'firmware'],
      [36, 'u16', 'mapping'],
      [37, 'u16', 'connectors'],
      [38, 'raw2', 'dateWords'],
    ],
  },
  {
    key: 'control',
    fc: FC.READ_HOLDING,
    address: 1000,
    count: 7,
    points: [
      [1000, 'f32', 'currentLimit'],
      [1002, 'f32', 'fallbackLimit'],
      [1004, 'u32', 'fallbackTimeout'],
      [1006, 'u16', 'ifStart'],
    ],
  },
  {
    key: 'state',
    core: true,
    fc: FC.READ_INPUT,
    address: 100,
    count: 1,
    points: [[100, 'u16', 'state']],
  },
  {
    key: 'meter',
    core: true,
    fc: FC.READ_INPUT,
    address: 102,
    count: 36,
    points: [
      [102, 'f32', 'currentL1'],
      [104, 'f32', 'currentL2'],
      [106, 'f32', 'currentL3'],
      [108, 'f32', 'voltageL1'],
      [110, 'f32', 'voltageL2'],
      [112, 'f32', 'voltageL3'],
      [126, 'f32', 'powerTotal'],
      [128, 'f32', 'sessionEnergy'],
      [130, 'u64', 'energyTotal'],
      [134, 'f32', 'fallbackCurrent'],
      [136, 'f32', 'maxCurrent'],
    ],
  },
  {
    key: 'alarms',
    fc: FC.READ_INPUT,
    address: 400,
    count: 3,
    points: [
      [400, 'u16', 'errorBits'],
      [401, 'u16', 'warningBits'],
      [402, 'u16', 'waitingBits'],
    ],
  },
];

export const blockOf = (key) => BLOCKS.find((b) => b.key === key);

/** The largest read (Modbus allows 125 registers). */
export const MAX_READ = 125;

/** Waiting bitset (402): bit 6 = the Modbus fallback is active, bit 2 = charge paused. */
export const WAITING_BITS = { PAUSED: 1 << 2, FALLBACK: 1 << 6 };

/**
 * The charging current, in amperes. The page gives 0 to 32 A for the Current
 * Limit (1000); Gladys writes 0 (never from a button: below 6 A the charger
 * gives nothing) or a whole 6 A to 32 A, capped further by the configured
 * ceiling (16 A by default) and by the Max Charging Current read (136).
 */
export const CURRENT = {
  min: 6,
  max: 32,
  defaultCeiling: 16,
};

/** Minimum firmware of the Modbus map (manufacturer's page), by family. */
export const MIN_FIRMWARE = { delta: '03.08.59', other: '03.09.88' };

/** Chargepoint State (input register 100). */
export const STATES = {
  0: 'Available',
  1: 'Preparing',
  2: 'Charging',
  3: 'SuspendedEVSE',
  4: 'SuspendedEV',
  5: 'Finishing',
  6: 'Reserved',
  7: 'Unavailable',
  8: 'Faulted',
};

/** Manifest actions. */
export const ACTIONS = {
  TEST_CONNECTION: 'test_connection',
  ACCEPT_INDEX: 'accept_held_index',
};

/**
 * Feature roles: the last part of the feature external ids, published
 * forever: never rename one.
 */
export const ROLE = {
  STATUS: 'status',
  CONNECTOR: 'connector',
  CHARGING_STATE: 'charging-state',
  PLUGGED: 'plugged',
  ERROR: 'error',
  STOPPED: 'stopped',
  FALLBACK: 'fallback',
  POWER: 'power',
  CURRENT_L1: 'current-l1',
  CURRENT_L2: 'current-l2',
  CURRENT_L3: 'current-l3',
  VOLTAGE_L1: 'voltage-l1',
  VOLTAGE_L2: 'voltage-l2',
  VOLTAGE_L3: 'voltage-l3',
  ENERGY_INDEX: 'energy-index',
  SESSION_ENERGY: 'session-energy',
  CURRENT_LIMIT: 'current-limit',
  STOP: 'stop',
  START: 'start',
  SET_CURRENT: 'set-current',
};

/** The value a `button/push` feature sends (BUTTON_PUSH.PRESSED of the core). */
export const PRESSED = 1;

/** The lifetime counter (kWh), guarded before it reaches Gladys (src/guard.js). */
export const COUNTERS = [ROLE.ENERGY_INDEX];
/** The meter never rises faster than this on average (22 kW at most, with a margin). */
export const INDEX_MAX_KW = 25;
/** kWh always accepted on top (a late read). */
export const INDEX_SLACK_KWH = 0.05;

export const LIMITS = {
  /** Gladys accepts 300 states a minute for the whole integration. */
  statesPerMinute: 300,
  statesPerRequest: 100,
  /** Commands waiting in the queue at most. */
  queue: 16,
  /** An optional block failing this many reads in a row is skipped for the next 10 reads. */
  optionalFailures: 3,
  optionalSkip: 10,
};

export const TIMINGS = {
  /** Opening the TCP connection of a poll. */
  connectTimeout: 3 * SECOND,
  /** A session closed gracefully waits this long for the charger to close its side. */
  closeWait: 500,
  /** One answer. */
  requestTimeout: 2 * SECOND,
  /** A refused connection of a stop is tried again this often, until its deadline. */
  connectRetry: 250,
  /** Failed reads: 30 s, 1, 2, then 5 minutes, never shorter than the interval. */
  backoff: [30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE],
  /** The time of the last read goes to /data at most once a minute. */
  attemptWriteEvery: MINUTE,
  /** A read or a write of /data that takes longer is given up (a stuck disk never holds anything). */
  storeWait: 2 * SECOND,
  /** The publisher sends what is pending every second; unchanged states again every 30 min. */
  flushInterval: SECOND,
  stateHeartbeat: 30 * MINUTE,
  /**
   * Gladys waits 5 s for the ack: every click is answered by 3.5 s (a command
   * or a stop still running goes on, and the answer says what is known); a
   * stop is tried (connection refused, closed, timeout) until 3 s after its
   * click.
   */
  commandSendBy: 3_000,
  commandAnswerBy: 3_500,
  commandConnectMax: 2_000,
  commandReadMax: 1_500,
  commandMinRead: 300,
  commandMinSend: 300,
  /** A command waiting its turn (a scene setting several values) starts within 15 s, or never. */
  queueWindow: 15 * SECOND,
  /** The configuration could not be read from Gladys: tried again this often, forever. */
  configRetry: 30 * SECOND,
  /** Reads after a command: its effect, then a check. */
  followUps: [5 * SECOND, 20 * SECOND],
  /** A stop is written again only once the charger had the time to apply it. */
  applyDelay: 5 * SECOND,
  /** The stop waits this long at most for /data before its first byte (a stuck disk never holds it). */
  stopSaveWait: 200,
  /** A stop not seen applied is checked this often (read, then written again), never ended by time. */
  stopRetry: 15 * SECOND,
  /** A value set elsewhere after a stop is read again this soon: two reads in a row let the stop go. */
  holdConfirm: 2 * SECOND,
  /** A check that gave its turn up to a click or a command is tried again this soon. */
  checkYield: SECOND,
  /** Last values older than this are never sent again to Gladys (connected, device created). */
  freshFor: 2 * MINUTE,
  /** "Accept the held index": the second click 3 s to 5 min after the first. */
  acceptAfter: 3 * SECOND,
  acceptWithin: 5 * MINUTE,
  /**
   * The Current Limit set by Gladys is written again at least every third of
   * the Fallback Timeout read on the charger (30 s to 30 min, 300 s by
   * default), never more often than every 10 s; 10 s while the timeout is
   * unknown. A failed read is tried again within 5 s meanwhile.
   */
  heartbeatMin: 10 * SECOND,
  keepAliveRetry: 5 * SECOND,
};

/** A Current Limit read back equal to the value written: within this (FLOAT32). */
export const CURRENT_TOLERANCE = 0.05;
