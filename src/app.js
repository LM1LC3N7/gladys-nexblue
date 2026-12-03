// -----------------------------------------------------------------------------
// The integration: the NexBlue charger typed in the configuration (its IP
// address and unit id), one read of its registers every poll interval over
// one Modbus TCP connection, the Gladys device and its states, the transport
// badge, the buttons, the commands, the stop and the Current Limit kept
// alive. index.js only wires the SDK handlers to it (src/handlers.js).
//
// One Modbus connection at a time (the "line"), one request at a time on it:
// a poll is one session of a few reads, closed after; the commands take the
// line from a poll (the poll is dropped, nothing of it published); the stop
// takes it from anything.
//
// Identity: the Serial Number of input registers 16-27, read first in every
// session (with the model, the firmware and the Date that gives the order of
// the multi-register values); a read without a serial number publishes
// nothing; another serial is another device.
//
// Reads:
//   - never sooner than the interval after the last one: not for the test
//     button, a Discovery scan, a reconnection to Gladys, a configuration
//     saved unchanged, nor a restart (the time of the last read is kept in
//     /data, written at most once a minute, BEFORE the read); only the reads
//     that follow a command (5 s, 20 s);
//   - an answer for an old configuration (generation) publishes nothing; a
//     read begun before a command left is not applied; a value not read this
//     time is never republished as new, nor values older than 2 minutes;
//   - the energy index goes through src/guard.js: never 0, never a drop nor
//     a jump published without the user ("Accept the held index").
//
// The Current Limit (1000) set by Gladys must be written again before the
// Fallback Timeout of the charger (1004, 30 s to 30 min), or the charger
// applies its Fallback Limit (1002) (manufacturer's page). Once the user set
// a current, every poll of that charger writes it again in the same session,
// and the interval is at most a third of the timeout (10 s at least); a
// failed read is tried again within 5 s. It ends when "Allow start and
// current" is turned off, the address or unit id changes, the ceiling drops
// below it, the charger shows another limit set elsewhere (fallback not
// active), or the integration restarts (not kept in /data: the charger then
// applies its Fallback Limit; status and docs say so).
//
// Commands ("Start charging", the charging current):
//   - refused unless "Allow start and current" is on, checked on arrival and
//     again right before the write (nothing runs in between);
//   - only to the charger whose serial number is read in the same session;
//   - bounded on arrival (6 A to the configured ceiling) and on the fresh
//     read (32 A, the page's maximum; the Max Charging Current read, 136),
//     and once more in src/modbus/protocol.js (registers 1000 and 1006 only);
//   - decided on a fresh read in the same session, never on the state in
//     memory; refused while a stop runs; one at a time, in their order of
//     arrival; confirmed only by the echo and a read back equal to the value
//     asked; else "sent, without confirmation" and spaced reads; answered by
//     3.5 s. Under OCPP control the charger refuses start and stop (its
//     exception is shown).
// The stop (IF_START 1006 = 0) protects: never held back by the option, the
// bounds, a command or a read in progress, a failed read, a backoff, a
// charger never read, an unknown order, an unreadable identity, nor a
// configuration not read yet (after a restart, a stop kept in /data is
// written again before it); every command that arrived before it and has not
// left is dropped; a refused connection is tried again every 250 ms for 3 s.
// A stop not seen applied (IF_START read back 0) is kept in /data and checked
// every 15 s: written again while the charger shows IF_START 1, an unknown
// value or nothing; let go only when the charger shows 0 or when a newer
// "Start" clicked in Gladys left. Never by time, never because a write never
// left (a refused connection, a stuck /data). One lock for the line: a
// session opens only once the previous one is closed.
//
// In-memory times (deadlines, the time of the last read) are on a monotonic
// clock (`clock`); the guard of the energy index on the session clock (the
// wall clock at the start plus the monotonic time since); the wall clock
// (`now`) only to date /data.
// -----------------------------------------------------------------------------

import { DEVICE_TRANSPORTS, createLogger } from '@gladysassistant/integration-sdk';
import { addressKey, normalizeConfig } from './config.js';
import {
  BLOCKS,
  COUNTERS,
  CURRENT,
  CURRENT_TOLERANCE,
  IF_START,
  ILLEGAL_DATA_ADDRESS,
  LIMITS,
  NOT_APPLIED_EXCEPTIONS,
  PRESSED,
  ROLE as R,
  SECOND,
  TIMINGS,
  blockOf,
} from './constants.js';
import { SERVICE, buildDevice, deviceStates, idsOf, parseFeatureId } from './devices.js';
import { IndexGuard, margin } from './guard.js';
import { ERRORS, T, age, join, word } from './i18n.js';
import { firmwareCheck, interpret, serialOf } from './model.js';
import { ERROR_KINDS, ModbusError, errorReason, openSession, tcpConnect } from './modbus/client.js';
import {
  currentRequest,
  decodeBlock,
  detectOrder,
  isWriteEcho,
  parseRead,
  readRequest,
  startRequest,
} from './modbus/protocol.js';
import { StatePublisher } from './publisher.js';
import { fileStore, normalizeMemory } from './store.js';

/** A refusal: the message Gladys shows. */
class Refusal extends Error {}

const freshUnit = () => ({
  /** The values of the last read (only those read that time), and when it started. */
  values: undefined,
  /** The values of the last read, whatever the identity (status, identity check). */
  raw: undefined,
  readAt: -Infinity,
  online: undefined,
  failures: 0,
  wait: undefined,
  error: undefined,
  /** The blocks that failed in the last read. */
  failed: [],
  timer: undefined,
  running: undefined,
  followUps: new Set(),
});

const monotonic = () => performance.now();

/** The key of a charger: address, port, unit id. */
const targetKey = (t) => `${t.host}:${t.port}:${t.unitId}`;

const sameTarget = (a, b) =>
  Boolean(a && b) && a.host === b.host && a.port === b.port && a.unitId === b.unitId;

/** IF_START read as 0: the charge is stopped over Modbus. */
const stoppedRead = (value) => value === IF_START.STOP;

/** The value Gladys holds for a feature (`{ value, at }`, wall time), when known. */
function lastValueOf(device, featureId) {
  const feature = (device?.features ?? []).find((f) => f?.external_id === featureId);
  const value = Number(feature?.last_value);
  const at = Date.parse(feature?.last_value_changed ?? '');
  return feature?.last_value !== null &&
    feature?.last_value !== undefined &&
    Number.isFinite(value) &&
    Number.isFinite(at)
    ? { value, at }
    : undefined;
}

/**
 * Waits for `promise` at most `ms`: its outcome, or `fallback` (a function:
 * called only then, its value or rejection taken). A stuck promise never
 * holds the caller.
 */
function bounded(promise, ms, timers, fallback) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = timers.setTimeout(
        () => resolve(typeof fallback === 'function' ? fallback() : fallback),
        ms,
      );
    }),
  ]).finally(() => timers.clearTimeout(timer));
}

export class NexBlueApp {
  constructor({
    gladys,
    logger = createLogger({ name: 'nexblue' }),
    connect = tcpConnect,
    now = Date.now,
    clock = monotonic,
    timers = globalThis,
    store = fileStore(),
  }) {
    this.gladys = gladys;
    this.logger = logger;
    this.connect = connect;
    this.now = now;
    this.clock = clock;
    this.timers = timers;
    this.store = store;
    /** The session clock: the wall clock at the start + the monotonic time since. */
    this.wallStart = now();
    this.monoStart = clock();
    this.publisher = new StatePublisher({ gladys, logger, now: clock, timers });
    this.config = normalizeConfig();
    this.memory = normalizeMemory(null, now());
    /** /data could not be read: never overwritten (a guess would lose what it holds). */
    this.memoryUnreadable = false;
    this.memoryLoaded = undefined;
    this.unit = freshUnit();
    this.generation = 0;
    this.started = false;
    this.configRead = false;
    /** Counts the configurations saved; the last one saved (src/handlers.js onConfigUpdated). */
    this.configSeq = 0;
    this.savedRaw = undefined;
    /** The time of the last read sent to the charger (monotonic). */
    this.lastAttemptAt = -Infinity;
    this.lastStatus = undefined;
    this.published = undefined;
    this.badge = undefined;
    /** Optional blocks the firmware does not serve (until a restart), and those answered once. */
    this.absent = new Set();
    this.answered = new Set();
    /** Optional blocks that failed: { failures in a row, skipped until read number }; reads done. */
    this.optional = new Map();
    this.polls = 0;
    /** The session on the line: { kind: 'read' | 'command' | 'protect' | 'check', abort(), done }. */
    this.active = undefined;
    /** Commands and stops waiting for the line (a poll does not start meanwhile). */
    this.reserved = 0;
    /** The commands waiting, in order, and the worker running them. */
    this.queue = [];
    this.worker = undefined;
    /** The stops waiting, and their worker. */
    this.stops = [];
    this.stopWorker = undefined;
    /** Counts the stops: a command that arrived before the current count gives way. */
    this.protectSeq = 0;
    /** When the last write left (a read begun before it is not applied). */
    this.lastSentAt = -Infinity;
    /** The stops not seen applied (IF_START 1006 = 0), one per charger (targetKey). */
    this.stopGuards = new Map();
    this.checking = false;
    /** Counter guards: role -> IndexGuard, for `counterSerial` (session dates). */
    this.counterGuards = new Map();
    this.counterSerial = undefined;
    this.savedCounters = undefined;
    /** The reference read from /data, unchanged since: its wall date is kept there. */
    this.keptWall = undefined;
    /** The first press of "Accept the held index": { serial, list, at, listedAt }. */
    this.pendingAccept = undefined;
    /** The Current Limit Gladys keeps writing: { serial, amps, error }, or undefined. */
    this.heartbeat = undefined;
    /** While it lives: the longest wait between two reads (ms). */
    this.keepAlive = undefined;
    /**
     * The order of the multi-register values of the last identity read: found
     * from its Date (src/modbus/protocol.js detectOrder), else the one kept in
     * /data for that same serial number (reading only), else unknown.
     */
    this.order = undefined;
    /** Whether the last identity read found the order from its Date. */
    this.orderSure = false;
    /** Sessions whose identity read found the order from the Date: session -> order (writes only then). */
    this.orderSessions = new WeakMap();
    /** Why the rewriting of the Current Limit ended last (shown until a new one or a restart). */
    this.heartbeatEnded = undefined;
    /** The last stop write the charger refused with an exception (OCPP control?). */
    this.stopRefused = false;
  }

  /** The monotonic clock (every in-memory time). */
  mono() {
    return this.clock();
  }

  /** The stop held for the charger of the configuration (else any other one held), or undefined. */
  get stopGuard() {
    const target = this.target();
    return (
      (target && this.stopGuards.get(targetKey(target))) ?? this.stopGuards.values().next().value
    );
  }

  /** The stop held for `target`, or undefined. */
  guardOf(target) {
    return target ? this.stopGuards.get(targetKey(target)) : undefined;
  }

  /** Whether `guard` is still the stop held for its charger. */
  alive(guard) {
    return Boolean(guard) && this.stopGuards.get(targetKey(guard.target)) === guard;
  }

  /** The session clock (ms since epoch): never moved by a wall clock set by NTP. */
  sessionNow() {
    return this.wallStart + (this.mono() - this.monoStart);
  }

  /** The charger of the configuration: { host, port, unitId }, or undefined. */
  target() {
    const a = this.config.address;
    const unitId = this.config.unitId;
    return a && unitId ? { host: a.host, port: a.port, unitId } : undefined;
  }

  /** The serial number of the last read, when its identity matched. */
  get serial() {
    return this.unit.values?.serial;
  }

  // --- /data ----------------------------------------------------------------

  /** Loads /data once (the stop kept there belongs to the whole run); never waits longer than 2 s. */
  loadMemory() {
    if (!this.memoryLoaded) {
      this.memoryLoaded = (async () => {
        const loading = Promise.resolve().then(() => this.store.load());
        let result;
        try {
          result = await bounded(loading, TIMINGS.storeWait, this.timers, () => ({
            unreadable: true,
            slow: true,
          }));
        } catch {
          result = { unreadable: true };
        }
        if (result?.unreadable) {
          this.memoryUnreadable = true;
          this.logger.warn(
            `NexBlue: /data/nexblue-state.json ${result.slow ? 'too slow to read' : 'cannot be read'}: it is never overwritten`,
          );
          this.memory = normalizeMemory(null, this.now());
          if (result.slow) {
            // Read later all the same: its stops are written then (never lost to a slow
            // disk); nothing else of it is taken, and the file is still never overwritten.
            loading
              .then((late) => {
                if (late?.unreadable || this.closed) return;
                const kept = normalizeMemory(late?.data ?? null, this.now());
                if (kept.stops.length > 0) {
                  this.logger.warn('NexBlue: /data read late: its stops are written now');
                }
                this.resumeKeptStops(kept.stops);
              })
              .catch(() => {});
          }
          return;
        }
        this.memory = normalizeMemory(result?.data ?? null, this.now());
      })();
    }
    return this.memoryLoaded;
  }

  /** Writes /data; false when it failed or took longer than 2 s (it may still land later). */
  async saveMemory() {
    if (this.memoryUnreadable) {
      return false;
    }
    try {
      const saved = await bounded(
        Promise.resolve()
          .then(() => this.store.save(this.memory))
          .then(() => true),
        TIMINGS.storeWait,
        this.timers,
        false,
      );
      if (!saved) this.logger.warn('NexBlue: saving the state to /data takes too long');
      return saved;
    } catch (err) {
      this.logger.warn(`NexBlue: saving the state to /data failed: ${err?.code ?? 'error'}`);
      return false;
    }
  }

  /** A save nobody waits for (its outcome is logged by saveMemory). */
  saveLater() {
    this.saveMemory().catch(() => {});
  }

  /** The stops not seen applied, in /data (or none). */
  persistStop() {
    const stops = [...this.stopGuards.values()].map((g) => ({
      ...g.target,
      since: g.since,
      written: g.written,
      from: g.from ?? null,
    }));
    if (JSON.stringify(stops) === JSON.stringify(this.memory.stops ?? [])) {
      return Promise.resolve(true);
    }
    this.memory.stops = stops;
    // The first one also as `stop`, the field an older version reads.
    this.memory.stop = stops[0] ?? null;
    return this.saveMemory();
  }

  /**
   * Stops read from /data: each one is written again at once to the charger
   * it was sent to, without a read first, then checked every 15 s like any
   * stop. A stop already held for that charger is kept as it is.
   */
  resumeKeptStops(stops) {
    for (const kept of stops ?? []) {
      const target = { host: kept.host, port: kept.port, unitId: kept.unitId };
      if (this.guardOf(target)) continue;
      const guard = this.newStopGuard(target, undefined);
      guard.since = kept.since;
      this.stopGuards.set(targetKey(target), guard);
      this.logger.warn('NexBlue: a stop kept in /data is written again');
      this.queueStop({ target, received: this.mono(), fromBoot: true });
    }
  }

  /**
   * At the start of the container, before the configuration is read: the
   * stops kept in /data (not seen applied before the restart) are written
   * again. A /data too slow to read (2 s) still gives its stops when it
   * answers later (loadMemory).
   */
  async boot() {
    await this.loadMemory();
    this.resumeKeptStops(this.memory.stops);
  }

  // --- Lifecycle -------------------------------------------------------------

  /**
   * `fresh`: started for a new address while running (a read may go at
   * once); otherwise (container start) the first read waits for the interval
   * after the last read kept in /data.
   */
  async start(raw = {}, { fresh = false } = {}) {
    this.stop();
    // Set at once: a `connected` or a configuration saved during this start
    // compares with it (never a restart, never a read before the interval).
    this.config = normalizeConfig(raw);
    const generation = this.generation;
    await this.unit.running;
    await this.loadMemory();
    if (generation !== this.generation) {
      return;
    }
    this.unit = freshUnit();
    this.absent.clear();
    this.answered.clear();
    this.optional.clear();
    // The Current Limit kept alive belongs to the configuration that set it.
    this.fallbackTimeout = undefined;
    this.endHeartbeat();
    this.stopRefused = false;
    this.published = undefined;
    this.badge = undefined;
    this.lastStatus = undefined;
    this.publisher.start();
    if (!this.target()) {
      await this.publishAll();
      return;
    }
    await this.setStatus(false, this.status());
    if (generation !== this.generation) {
      return;
    }
    const wait = fresh ? 0 : this.firstWait();
    if (wait > 0) {
      this.schedule(wait);
      await this.publishAll();
      return;
    }
    await this.tick();
  }

  /** The wait before the first read after a container start, from the time kept in /data. */
  firstWait() {
    if (this.memoryUnreadable) {
      // The time of the last read is unknown: a whole interval.
      return this.interval;
    }
    const stored = this.memory.lastAttemptAt;
    if (stored === null) {
      return 0;
    }
    this.lastAttemptAt = Math.max(this.lastAttemptAt, this.mono() - (this.now() - stored));
    // A read may have left up to a minute after the time kept (written at most once a minute).
    const due = stored + TIMINGS.attemptWriteEvery + this.interval;
    return Math.min(this.interval, Math.max(0, due - this.now()));
  }

  stop() {
    this.generation += 1;
    this.clearTimer();
    if (this.configTimer) {
      this.timers.clearTimeout(this.configTimer);
      this.configTimer = undefined;
    }
    for (const handle of this.unit.followUps) {
      this.timers.clearTimeout(handle);
    }
    this.unit.followUps.clear();
    // A read or a command of this configuration ends; a stop or a check has its own target.
    if (this.active && ['read', 'command'].includes(this.active.kind)) {
      this.active.abort('stopped');
    }
    this.publisher.stop();
  }

  /** The container stops: every timer, the check of the stop too (it is in /data). */
  shutdown() {
    this.stop();
    for (const guard of this.stopGuards.values()) {
      if (guard.timer) this.timers.clearTimeout(guard.timer);
      guard.timer = undefined;
    }
    this.closed = true;
  }

  clearTimer() {
    if (this.unit.timer) {
      this.timers.clearTimeout(this.unit.timer);
      this.unit.timer = undefined;
    }
  }

  /**
   * Connected to Gladys. The first time, start; after a reconnection, resend
   * what Gladys keeps in memory only (status, Discovery list, badge) and the
   * recent states, without reading the charger.
   */
  async connected(raw = {}) {
    this.configRead = true;
    if (!this.started) {
      this.started = true;
      await this.start(raw);
      return;
    }
    if (this.needsRestart(raw)) {
      await this.start(raw, { fresh: true });
      return;
    }
    const previous = this.config;
    this.config = normalizeConfig(raw);
    this.published = undefined;
    this.badge = undefined;
    this.lastStatus = undefined;
    this.gladys.forgetPublishedStates?.();
    this.rescheduleOnNewInterval(previous);
    await this.publishAll();
  }

  /**
   * Connected to Gladys: reads the configuration, tried again every 30 s
   * while it fails (with a status), forever, then `connected`.
   */
  async onConnected(getConfig) {
    if (this.configTimer) {
      this.timers.clearTimeout(this.configTimer);
      this.configTimer = undefined;
    }
    // A configuration saved after this request was sent wins over its answer.
    const seq = this.configSeq;
    let raw;
    try {
      raw = await getConfig();
    } catch (err) {
      this.logger.warn(`NexBlue: reading the configuration failed: ${err.message}`);
      this.lastStatus = undefined;
      await this.setStatus(false, T.configUnreadable);
      if (!this.closed) {
        this.configTimer = this.timers.setTimeout(() => {
          this.configTimer = undefined;
          this.onConnected(getConfig).catch(() => {});
        }, TIMINGS.configRetry);
      }
      return;
    }
    await this.inOrder(() => {
      if (seq !== this.configSeq) {
        this.logger.debug('NexBlue: configuration read before a newer save: the newer one kept');
        return this.connected(this.savedRaw);
      }
      return this.connected(raw);
    });
  }

  /** Configurations (read or saved) applied one at a time, in their order of arrival. */
  inOrder(fn) {
    const run = (this.configChain ?? Promise.resolve()).then(fn);
    this.configChain = run.catch(() => {});
    return run;
  }

  /** A new address or unit id restarts (an interval, the option, the ceiling only apply). */
  needsRestart(raw) {
    const next = normalizeConfig(raw);
    return (
      JSON.stringify(next.address ?? null) !== JSON.stringify(this.config.address ?? null) ||
      next.unitId !== this.config.unitId ||
      next.invalid !== this.config.invalid
    );
  }

  rescheduleOnNewInterval(previous) {
    const u = this.unit;
    if (
      this.config.pollInterval !== previous.pollInterval &&
      this.config.address &&
      !u.running &&
      u.online !== false &&
      u.timer
    ) {
      this.schedule();
    }
  }

  /**
   * The configuration saved: applied in order of arrival, the last one wins
   * (each one waits for the one before it).
   */
  configUpdated(raw = {}) {
    // Counted on arrival: a `getConfig()` answer that left before it is stale.
    this.configSeq += 1;
    this.savedRaw = raw;
    return this.inOrder(() => this.applyConfig(raw));
  }

  async applyConfig(raw) {
    this.configRead = true;
    if (!this.started) {
      this.started = true;
      await this.start(raw, { fresh: true });
      return;
    }
    if (this.needsRestart(raw)) {
      await this.start(raw, { fresh: true });
      return;
    }
    const previous = this.config;
    this.config = normalizeConfig(raw);
    this.rescheduleOnNewInterval(previous);
    if (this.config.allowCommands !== previous.allowCommands) {
      this.logger.info(
        `NexBlue start and current ${this.config.allowCommands ? 'allowed' : 'disabled'}`,
      );
    }
    if (this.heartbeat && (!this.config.allowCommands || this.heartbeat.amps > this.ceilingFor())) {
      // Never written again without the option, nor above the new ceiling.
      this.endHeartbeat('option off or ceiling lowered');
    }
    if (
      this.config.language !== previous.language ||
      this.config.maxCurrent !== previous.maxCurrent
    ) {
      this.published = undefined;
    }
    await this.publishAll();
  }

  async setStatus(connected, message) {
    const key = JSON.stringify([connected, message ?? null]);
    if (key === this.lastStatus) {
      return;
    }
    this.lastStatus = key;
    await this.gladys
      .setConnectionStatus(connected, message)
      .catch((err) => this.logger.warn(`setConnectionStatus failed: ${err.message}`));
  }

  // --- The line (one Modbus connection at a time) ------------------------------

  /**
   * Runs `fn(session)` on its own connection to `target`; the line is held
   * until it ends. The only lock of the line: a session opens only once no
   * other holds it (a stop ends any other session first and waits for its
   * end). `yieldTo()`: checked right before the line is taken, with no
   * `await` in between; true gives the turn up. `retryUntil`: a refused
   * connection is tried again every 250 ms until then (nothing is sent
   * before the connection, so this never repeats a write).
   */
  async useLine(kind, target, timeoutMs, fn, { retryUntil, yieldTo } = {}) {
    while (this.active) {
      if (kind === 'protect' && this.active.kind !== 'protect') {
        this.active.abort('line taken');
      }
      await this.active.done;
    }
    if (yieldTo?.()) {
      throw Object.assign(new ModbusError(ERROR_KINDS.ABORTED, 'turn given up'), {
        yielded: true,
      });
    }
    let finish;
    const record = {
      kind,
      aborted: false,
      opener: undefined,
      session: undefined,
      done: new Promise((resolve) => {
        finish = resolve;
      }),
      abort: (message) => {
        record.aborted = true;
        record.opener?.abort();
        record.session?.abort(message);
      },
    };
    this.active = record;
    try {
      let session;
      for (;;) {
        const attemptMs =
          retryUntil === undefined
            ? timeoutMs
            : Math.min(timeoutMs, Math.max(100, retryUntil - this.mono()));
        record.opener = openSession({
          host: target.host,
          port: target.port,
          unitId: target.unitId,
          connect: this.connect,
          timeoutMs: attemptMs,
          timers: this.timers,
          now: () => this.mono(),
        });
        try {
          session = await record.opener.promise;
          break;
        } catch (err) {
          const again =
            err.kind === ERROR_KINDS.UNREACHABLE &&
            !record.aborted &&
            retryUntil !== undefined &&
            this.mono() + TIMINGS.connectRetry < retryUntil;
          if (!again) {
            throw err;
          }
        }
        await new Promise((resolve) => this.timers.setTimeout(resolve, TIMINGS.connectRetry));
        if (record.aborted) {
          throw new ModbusError(ERROR_KINDS.ABORTED, 'line taken');
        }
      }
      record.session = session;
      if (record.aborted) {
        session.abort();
        throw new ModbusError(ERROR_KINDS.ABORTED, 'line taken');
      }
      return await fn(session, record);
    } finally {
      // The line is free only once the connection is closed (never two at once).
      await record.session?.close();
      if (this.active === record) {
        this.active = undefined;
      }
      finish();
    }
  }

  /** Ends the session on the line when it is one of `kinds`, and waits for its end. */
  async takeLine(kinds) {
    const current = this.active;
    if (current && kinds.includes(current.kind)) {
      current.abort('line taken');
      await current.done;
    }
  }

  /**
   * One block read in `session`: its raw values decoded (src/modbus/protocol.js),
   * the multi-register ones in the order known. The identity block gives the
   * order: from its Date (kept in /data with the serial number, and the only
   * order a write is made in, in that same session), else the one kept in
   * /data for that same serial number (reading only), else none.
   */
  async readBlock(session, block, options) {
    const pdu = await session.request(readRequest(block), options);
    const words = parseRead(block, pdu);
    if (words === undefined) {
      // An answer of the wrong size: the session is not trusted any more.
      session.fail(new ModbusError(ERROR_KINDS.PROTOCOL, 'answer of the wrong size'));
      throw new ModbusError(ERROR_KINDS.PROTOCOL, 'answer of the wrong size', { sent: true });
    }
    let values = decodeBlock(block, words, this.order);
    if (values.dateWords) {
      const order = this.orderOf(session, values);
      if (order !== this.order) {
        this.order = order;
        values = decodeBlock(block, words, order);
      }
    }
    return values;
  }

  /**
   * The order of an identity block read in `session`: from its Date (noted
   * for the session: writes need it), else the one kept in /data for that
   * same serial number (a replaced charger never inherits it), else none.
   */
  orderOf(session, values) {
    const serial = serialOf(values.serial);
    const found = detectOrder(values.dateWords);
    this.orderSure = Boolean(found);
    if (found) {
      this.orderSessions.set(session, found);
      this.noteOrder(found, serial);
      return found;
    }
    const kept = this.memory.order;
    return kept && serial && this.memory.orderSerial === serial ? kept : undefined;
  }

  /** The order of `session` when its own Date gave it, else undefined (nothing written). */
  writeOrder(session) {
    const order = this.orderSessions.get(session);
    return order !== undefined && order === this.order ? order : undefined;
  }

  /** An order read from the Date, kept in /data with the serial number it was read on. */
  noteOrder(order, serial) {
    const owner = serial ?? null;
    if (order === this.memory.order && owner === this.memory.orderSerial) return;
    if (this.memory.order && this.memory.orderSerial === owner) {
      this.logger.warn(`NexBlue: the order of the 32-bit values changed to ${order}`);
    }
    this.memory.order = order;
    this.memory.orderSerial = owner;
    this.saveLater();
  }

  /** Blocks read now and interpreted together (any failure throws). */
  async readValues(session, keys, options) {
    const raw = {};
    for (const key of keys) {
      Object.assign(raw, await this.readBlock(session, blockOf(key), options));
    }
    return interpret(raw);
  }

  // --- Polling ---------------------------------------------------------------

  /** The poll interval, shortened while Gladys keeps a Current Limit alive. */
  get interval() {
    const configured = this.config.pollInterval * SECOND;
    return this.keepAlive === undefined ? configured : Math.min(configured, this.keepAlive);
  }

  /** The earliest time the next polling read may go: the interval after the last one. */
  get due() {
    return this.lastAttemptAt + this.interval;
  }

  /** The next read: after its backoff, else the interval; never sooner than the interval after the last read. */
  schedule(delay) {
    const u = this.unit;
    this.clearTimer();
    if (this.closed) return;
    let wait = delay ?? (u.online === false ? u.wait : this.interval);
    if (u.online === false && this.keepAlive !== undefined) {
      // A failed read while a Current Limit is kept alive: tried again within 5 s
      // (the charger must hear from Gladys before its timeout), not the interval.
      wait = Math.max(0, wait ?? this.keepAlive);
    } else if (delay === undefined && this.keepAlive !== undefined) {
      // While a Current Limit is kept alive the interval counts from the START of
      // the last read (never from its end): one write every third of the timeout.
      wait = Math.max(0, Math.min(this.interval, this.due - this.mono()));
    } else {
      wait = Math.max(wait ?? this.interval, Math.min(this.interval, this.due - this.mono()), 0);
    }
    const generation = this.generation;
    u.timer = this.timers.setTimeout(() => {
      u.timer = undefined;
      if (generation === this.generation && u === this.unit) {
        this.tick().catch(() => this.logger.error('NexBlue refresh failed'));
      }
    }, wait);
  }

  /**
   * A poll that found the line taken (a stop, a command, a check): the next
   * turn, or a second later while the keep-alive lives (the charger must hear
   * from Gladys before its timeout, whatever holds the line).
   */
  scheduleBusy() {
    // Never sooner than the interval after the last read (a read dropped by a
    // command or a stop is followed by their own reads at 5 s).
    this.schedule(this.keepAlive === undefined ? undefined : SECOND);
  }

  /** One read at a time: a tick during a read joins it. */
  tick() {
    const u = this.unit;
    if (!u.running) {
      u.running = this.run().finally(() => {
        u.running = undefined;
      });
    }
    return u.running;
  }

  /** Keeps the time of this read; in /data BEFORE the read, at most once a minute (2 s at most). */
  async noteAttempt() {
    this.lastAttemptAt = this.mono();
    const now = this.now();
    const stored = this.memory.lastAttemptAt;
    if (stored === null || now - stored >= TIMINGS.attemptWriteEvery || now < stored) {
      this.memory.lastAttemptAt = now;
      await this.saveMemory();
    }
  }

  async run() {
    const generation = this.generation;
    const target = this.target();
    if (!target) {
      return;
    }
    if (this.active || this.reserved > 0) {
      // A command, a stop or a check holds the line: the poll waits for the next turn
      // (a second only while the keep-alive lives: the charger must hear from Gladys).
      this.scheduleBusy();
      return;
    }
    await this.noteAttempt();
    if (generation !== this.generation) {
      return;
    }
    if (this.active || this.reserved > 0) {
      this.scheduleBusy();
      return;
    }
    const startedAt = this.mono();
    let result;
    let failure;
    try {
      result = await this.useLine(
        'read',
        target,
        TIMINGS.connectTimeout,
        async (session) => {
          const read = await this.readAll(session);
          // The Current Limit kept alive, written again in the same session.
          await this.beat(session, read.values, target);
          return read;
        },
        { yieldTo: () => this.reserved > 0 || this.stops.length > 0 },
      );
    } catch (err) {
      failure = err;
    }
    if (generation !== this.generation) {
      return;
    }
    let delay;
    let busy = false;
    if (failure?.kind === ERROR_KINDS.ABORTED) {
      this.logger.debug('NexBlue: read dropped, a command took the line');
      busy = true;
    } else if (failure) {
      delay = this.failed(failure);
    } else if (startedAt <= this.lastSentAt) {
      // Begun before a command left: it may show the state before it.
      this.logger.debug('NexBlue: read begun before a command, not applied');
    } else {
      await this.applyRead(result, startedAt);
    }
    if (generation !== this.generation) {
      return;
    }
    await this.publishAll();
    if (generation === this.generation) {
      if (busy) this.scheduleBusy();
      else this.schedule(delay);
    }
  }

  /**
   * Every block, one after the other, the identity first. A core block
   * refused fails the read; an optional block refused with "illegal data
   * address" before it was ever answered is not served by this firmware (not
   * read again until a restart); any other refusal leaves its values unknown
   * this time. A timeout, a closed connection or a wrong answer fails the
   * whole read when it hits a core block; on an optional one, the values
   * already read are kept and the rest waits for the next read.
   */
  async readAll(session) {
    const raw = {};
    const failed = [];
    this.polls += 1;
    let dead = false;
    for (const block of BLOCKS) {
      if (this.absent.has(block.key)) {
        continue;
      }
      if (dead || (!block.core && this.polls < (this.optional.get(block.key)?.skipUntil ?? 0))) {
        if (block.core) {
          throw new ModbusError(ERROR_KINDS.CLOSED, 'session lost on an optional block', {
            sent: true,
          });
        }
        failed.push(block.key);
        continue;
      }
      let values;
      try {
        values = await this.readBlock(session, block, { timeoutMs: TIMINGS.requestTimeout });
      } catch (err) {
        if (block.core || err.kind === ERROR_KINDS.ABORTED) {
          throw err;
        }
        failed.push(block.key);
        if (err.kind === ERROR_KINDS.REFUSED) {
          if (err.code === ILLEGAL_DATA_ADDRESS && !this.answered.has(block.key)) {
            failed.pop();
            this.absent.add(block.key);
            this.logger.info(`NexBlue: the firmware does not serve the ${block.key} registers`);
            continue;
          }
        } else {
          dead = true;
        }
        this.optionalFailed(block.key);
        this.logger.warn(
          `NexBlue: reading the ${block.key} registers failed (${errorReason(err)})`,
        );
        continue;
      }
      this.answered.add(block.key);
      this.optional.delete(block.key);
      Object.assign(raw, values);
    }
    return { values: interpret(raw), failed };
  }

  /**
   * An optional block failed: after LIMITS.optionalFailures failures in a row
   * it is skipped for LIMITS.optionalSkip reads (never blocking the others).
   */
  optionalFailed(key) {
    const entry = this.optional.get(key) ?? { failures: 0, skipUntil: 0 };
    entry.failures += 1;
    if (entry.failures >= LIMITS.optionalFailures) {
      entry.failures = 0;
      entry.skipUntil = this.polls + LIMITS.optionalSkip;
    }
    this.optional.set(key, entry);
  }

  /** The identity kept for the charger of the configuration, else undefined. */
  knownIdentity() {
    const id = this.memory.identity;
    return id && sameTarget(id, this.target()) ? id : undefined;
  }

  /** A read: the values of this read only (a value not read is unknown). */
  async applyRead({ values, failed }, startedAt) {
    const u = this.unit;
    u.online = true;
    u.failures = 0;
    u.wait = undefined;
    u.error = undefined;
    u.readAt = startedAt;
    u.failed = failed;
    u.raw = values;
    const target = this.target();
    if (!sameTarget(target, this.memory.target)) {
      this.memory.target = target;
      this.saveLater();
    }
    // The stop sees IF_START, whatever the identity (it was sent to this address).
    this.observe(values, startedAt);
    this.updateHeartbeat(values, true);
    if (values.serial) {
      this.identified(target, values.serial, values.model);
    }
    await this.adopt(values);
  }

  /** The values of a read go to the device of their serial number, when it was read. */
  async adopt(values) {
    const u = this.unit;
    if (!values.serial) {
      u.values = undefined;
      return;
    }
    const copy = { ...values };
    await this.guardCounters(copy);
    if (u.raw !== values) {
      // A newer read arrived meanwhile.
      return;
    }
    u.values = copy;
  }

  // --- The Current Limit kept alive ------------------------------------------------

  /** Ends the rewriting of the Current Limit (the charger applies its Fallback Limit at its timeout). */
  endHeartbeat(reason) {
    if (this.heartbeat && reason) {
      this.logger.info(`NexBlue: the current limit is no longer written again (${reason})`);
      this.heartbeatEnded = reason;
      this.lastStatus = undefined;
    } else if (!reason) {
      this.heartbeatEnded = undefined;
    }
    this.heartbeat = undefined;
    this.updateHeartbeat({});
  }

  /** Starts (or replaces) the rewriting of the Current Limit `amps` set on `serial`. */
  startHeartbeat(serial, amps) {
    this.heartbeat = { serial, amps, error: undefined };
    this.heartbeatEnded = undefined;
    this.updateHeartbeat({});
  }

  /**
   * The longest wait between two reads while the Current Limit is kept
   * alive: a third of the Fallback Timeout read (the last one known), never
   * under 10 s; 10 s while it was never read.
   */
  updateHeartbeat(values, fullRead = false) {
    if (values.fallbackTimeout !== undefined) this.fallbackTimeout = values.fallbackTimeout;
    else if (
      fullRead &&
      (values.currentLimit !== undefined ||
        values.fallbackLimit !== undefined ||
        values.ifStart !== undefined)
    ) {
      // The control block was read without a valid timeout: unknown (10 s).
      this.fallbackTimeout = undefined;
    }
    const before = this.keepAlive;
    if (!this.heartbeat) {
      this.keepAlive = undefined;
    } else {
      const timeout = this.fallbackTimeout;
      this.keepAlive =
        timeout === undefined
          ? TIMINGS.heartbeatMin
          : Math.max(TIMINGS.heartbeatMin, Math.floor((timeout * SECOND) / 3));
    }
    if (before !== this.keepAlive && this.keepAlive !== undefined) {
      this.logger.info(
        `NexBlue: reads every ${Math.round(this.interval / SECOND)} s to keep the current limit`,
      );
    }
  }

  /**
   * The Current Limit written again in a poll session, after its reads: only
   * with the option on, to the serial it was set on, in the order the Date of
   * this same session gave, never above the Max Charging Current (136) read in
   * this session, with no stop waiting nor held for this charger. A 136 not
   * read this time: nothing written this time; read under 6 A or below the
   * limit: the rewriting ends. Another limit read while the fallback is not
   * active was set elsewhere (the NexBlue app, the cloud): the rewriting ends.
   * A failure here never fails the read (the next poll, within the third of
   * the timeout, tries again).
   */
  async beat(session, values, target) {
    const hb = this.heartbeat;
    if (!hb || !sameTarget(target, this.target())) return;
    if (!this.config.allowCommands) {
      this.endHeartbeat('option off');
      return;
    }
    if (values.serial !== hb.serial) {
      hb.error = 'identity';
      hb.suspended = true;
      return;
    }
    const order = this.writeOrder(session);
    if (!order) {
      hb.error = 'order not confirmed';
      hb.suspended = true;
      return;
    }
    if (values.maxCurrent === undefined) {
      hb.error = 'maximum not read';
      hb.suspended = true;
      return;
    }
    hb.suspended = false;
    const ceiling = this.writeCeiling(values);
    if (ceiling === undefined || hb.amps > ceiling) {
      this.endHeartbeat('above the maximum of the charger');
      return;
    }
    if (
      values.currentLimit !== undefined &&
      values[R.FALLBACK] !== 1 &&
      Math.abs(values.currentLimit - hb.amps) > CURRENT_TOLERANCE
    ) {
      this.endHeartbeat('another limit was set elsewhere');
      return;
    }
    if (this.stops.length > 0 || this.stopWorker || this.guardOf(target)) return;
    const request = currentRequest(hb.amps, order);
    try {
      const echo = await session.request(request, {
        timeoutMs: TIMINGS.requestTimeout,
        beforeSend: () => {
          if (
            this.heartbeat !== hb ||
            !this.config.allowCommands ||
            this.stops.length > 0 ||
            this.stopWorker ||
            this.guardOf(target)
          ) {
            throw new Error('heartbeat ended');
          }
        },
      });
      if (!isWriteEcho(request, echo)) {
        session.fail(new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write'));
        throw new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write', { sent: true });
      }
      hb.error = undefined;
    } catch (err) {
      if (err?.kind === ERROR_KINDS.ABORTED) throw err;
      if (err?.beforeSend) return;
      hb.error = errorReason(err);
      this.logger.warn(`NexBlue: writing the current limit again failed (${hb.error})`);
    }
  }

  /** A failed read: the delay before the next one. */
  failed(err) {
    const u = this.unit;
    const reason = errorReason(err);
    const wait = Math.max(
      this.interval,
      TIMINGS.backoff[Math.min(u.failures, TIMINGS.backoff.length - 1)],
    );
    u.failures += 1;
    u.online = false;
    // While a Current Limit is kept alive, a failed read never waits longer.
    u.wait = this.keepAlive === undefined ? wait : Math.min(wait, TIMINGS.keepAliveRetry);
    u.error = reason;
    this.logger.warn(`NexBlue: ${reason}; next try in ${Math.round(u.wait / 1000)} s`);
    return u.wait;
  }

  // --- Identity ----------------------------------------------------------------------

  /**
   * A serial number read: the identity of this address. Another one is
   * another charger (a new device, the old one shown unreachable).
   */
  identified(target, serial, model) {
    const kept = this.knownIdentity();
    if (kept && kept.serial === serial && kept.model === (model ?? null)) {
      return;
    }
    if (kept && kept.serial !== serial) {
      this.logger.warn('NexBlue: another charger answers at this address');
    }
    this.memory.identity = { ...target, serial, model: model ?? null };
    this.published = undefined;
    this.saveLater();
  }

  // --- Status ------------------------------------------------------------------------

  /** Notes added to every status: the stop held or refused, the index held, the fallback. */
  notes(text) {
    let out = text;
    const held = this.stopGuard;
    if (held) {
      out = join(out, T.stopHeld(age(Math.max(0, this.now() - held.since))));
    }
    if (this.stopRefused) {
      out = join(out, T.stopRefusedNote);
    }
    for (const [, guard] of this.counterGuards) {
      if (guard.held) out = join(out, T.indexHeld(guard.held));
    }
    const raw = this.unit.raw;
    if (this.unit.online === true && raw) {
      if (raw[R.FALLBACK] === 1) out = join(out, T.fallbackActive);
      const check = firmwareCheck(raw.model, raw.firmware);
      if (check.below === true) out = join(out, T.oldFirmware(raw.firmware, check.minimum));
    }
    return out;
  }

  /** The connection status of the configuration screen. */
  status() {
    const u = this.unit;
    const c = this.config;
    if (!c.address) {
      return this.notes(c.invalid ? T.invalid(c.invalid) : T.noHost);
    }
    if (!c.unitId) {
      return this.notes(T.badUnit);
    }
    if (u.online === false) {
      const wait = age(u.wait ?? this.interval);
      return this.notes(
        [ERROR_KINDS.UNREACHABLE, ERROR_KINDS.TIMEOUT, ERROR_KINDS.CLOSED].includes(u.error)
          ? T.unreachable(addressKey(c.address), wait)
          : T.failing(u.error ?? 'error', wait),
      );
    }
    if (u.online === undefined) {
      return this.notes(
        u.timer && this.due > this.mono() ? T.waiting(age(this.due - this.mono())) : T.connecting,
      );
    }
    if (!u.values) {
      return this.notes(T.noSerial);
    }
    let text = T.connected(u.values.serial, u.values);
    if (u.failed.length > 0) {
      text = join(text, T.missingBlocks(u.failed.join(', ')));
    }
    if (!this.order) {
      text = join(text, T.noOrder);
    } else if (!this.orderSure) {
      text = join(text, T.orderUnsure);
    }
    if (this.heartbeatEnded && u.values[R.FALLBACK] !== 1) {
      text = join(text, T.heartbeatEnded);
    }
    if (this.heartbeat?.suspended) {
      text = join(text, T.heartbeatSuspended(this.heartbeat.error));
    } else if (this.heartbeat) {
      text = join(
        text,
        T.heartbeat(
          this.heartbeat.amps,
          Math.round(this.interval / SECOND),
          u.values.fallbackLimit,
          this.fallbackTimeout,
        ),
      );
    }
    return this.notes(text);
  }

  async updateStatus() {
    await this.setStatus(
      this.unit.online === true && Boolean(this.target()) && Boolean(this.unit.values),
      this.status(),
    );
  }

  // --- Energy index ------------------------------------------------------------------

  /** Session dates of wall dates (Gladys, /data), never later than now. */
  toSession(ref) {
    if (!ref || !Number.isFinite(ref.at)) return ref;
    const sessionNow = this.sessionNow();
    return { ...ref, at: Math.min(ref.at - (this.now() - sessionNow), sessionNow) };
  }

  /** The guards of `serial` (from Gladys and /data the first time), on the session clock. */
  countersOf(serial) {
    if (this.counterSerial !== serial) {
      this.counterGuards = new Map();
      this.counterSerial = serial;
      this.pendingAccept = undefined;
      this.savedCounters = undefined;
      this.keptWall = undefined;
      const saved = this.memory.counters?.serial === serial ? this.memory.counters.guards : {};
      const device = this.createdDevice(serial);
      const ids = idsOf(this.gladys, serial);
      const sessionNow = this.sessionNow();
      for (const role of COUNTERS) {
        const kept = saved[role]
          ? {
              last: this.toSession(saved[role].last),
              held: this.toSession(saved[role].held),
            }
          : undefined;
        const guard = new IndexGuard(
          this.toSession(lastValueOf(device, ids.feature(role))),
          kept,
          sessionNow,
        );
        this.counterGuards.set(role, guard);
        const last = guard.last;
        if (last && kept?.last && last.value === kept.last.value && last.at === kept.last.at) {
          // Unchanged since /data: its wall date stays there (never the bounded one).
          this.keptWall = { role, value: last.value, at: last.at, wall: saved[role].last.at };
        }
      }
    }
    return this.counterGuards;
  }

  /** Drops from `values` every counter its guard holds back; keeps the guards in /data. */
  async guardCounters(values) {
    const guards = this.countersOf(values.serial);
    const at = this.sessionNow();
    for (const role of COUNTERS) {
      if (values[role] === undefined) continue;
      if (!guards.get(role).accept(values[role], at)) {
        delete values[role];
      }
    }
    this.persistCounters();
  }

  /** The guards in /data (wall dates), when something changed; never waited for. */
  persistCounters() {
    if (!this.counterSerial) return;
    const offset = this.now() - this.sessionNow();
    const kept = this.keptWall;
    const state = { serial: this.counterSerial, guards: {} };
    for (const [role, guard] of this.counterGuards) {
      const s = guard.state();
      if (!s.last) continue;
      const toWall = (ref) => {
        if (!ref || !Number.isFinite(ref.at)) return ref;
        if (
          ref === s.last &&
          kept?.role === role &&
          ref.value === kept.value &&
          ref.at === kept.at
        ) {
          return { ...ref, at: kept.wall };
        }
        return { ...ref, at: Math.round(ref.at + offset) };
      };
      state.guards[role] = { last: toWall(s.last), held: toWall(s.held) };
    }
    const key = JSON.stringify([
      [...this.counterGuards].map(([, g]) => [g.last, g.held]),
      Math.round(offset / 60_000),
      this.counterSerial,
    ]);
    if (key === this.savedCounters) return;
    this.memory.counters = state;
    this.saveMemory().then((ok) => {
      if (ok) this.savedCounters = key;
    });
  }

  /**
   * "Accept the held index", two presses: the first lists the value held;
   * the second, from 3 s to 5 minutes later, accepts exactly that one (a
   * value held since that moved beyond what the charger may have drawn since
   * the first press is not accepted).
   */
  async acceptIndex() {
    const serial = this.counterSerial;
    const held = [...this.counterGuards]
      .filter(([, g]) => g.held)
      .map(([role, g]) => ({
        role,
        direction: g.held.direction,
        from: g.held.from,
        to: g.held.to,
      }));
    const pending = this.pendingAccept;
    this.pendingAccept = undefined;
    const mono = this.mono();
    const elapsed = pending ? mono - pending.at : undefined;
    if (
      pending &&
      pending.serial === serial &&
      elapsed >= TIMINGS.acceptAfter &&
      elapsed <= TIMINGS.acceptWithin
    ) {
      const accepted = [];
      const skipped = [];
      const now = this.sessionNow();
      for (const item of pending.list) {
        const guard = this.counterGuards.get(item.role);
        const h = guard?.held;
        if (
          h &&
          h.from === item.from &&
          h.direction === item.direction &&
          h.to >= item.to &&
          h.to - item.to <= margin(pending.listedAt, now)
        ) {
          guard.acceptHeld();
          accepted.push(item);
        } else {
          skipped.push(item);
        }
      }
      this.logger.info(
        `NexBlue: index accepted by the user: ${accepted.length > 0 ? 'yes' : 'no'}`,
      );
      return T.accept.done(accepted, skipped);
    }
    if (!serial || held.length === 0) {
      return T.accept.nothing;
    }
    this.pendingAccept = { serial, list: held, at: mono, listedAt: this.sessionNow() };
    return T.accept.confirm(held);
  }

  // --- Gladys ----------------------------------------------------------------

  createdDevice(serial = this.serial) {
    if (!serial) return undefined;
    const id = idsOf(this.gladys, serial).device;
    return (this.gladys.devices ?? []).find((d) => d?.external_id === id);
  }

  /** Every created device of this integration (another serial included). */
  createdDevices() {
    return (this.gladys.devices ?? []).filter(
      (d) => typeof d?.external_id === 'string' && d.external_id.includes(`:${SERVICE}:`),
    );
  }

  /**
   * The highest current Gladys may set now: the configured ceiling, 32 A (the
   * page's maximum), and the Max Charging Current read on the charger (136,
   * rounded down) when known. `values`: a fresh read (a command), else the
   * last read.
   */
  ceilingFor(values = this.unit.values) {
    const read = values?.maxCurrent;
    const charger = Number.isFinite(read) && read >= CURRENT.min ? Math.floor(read) : CURRENT.max;
    return Math.min(this.config.maxCurrent, CURRENT.max, charger);
  }

  /**
   * The highest current Gladys may WRITE, from `values` read in the same
   * session: the configured ceiling, 32 A and the Max Charging Current (136)
   * rounded down; undefined (nothing written) when 136 is unknown or under
   * 6 A (never 32 A by default).
   */
  writeCeiling(values) {
    const read = values?.maxCurrent;
    if (!Number.isFinite(read) || Math.floor(read) < CURRENT.min) return undefined;
    return Math.min(this.config.maxCurrent, CURRENT.max, Math.floor(read));
  }

  async publishAll() {
    const generation = this.generation;
    await this.publishDevices();
    if (generation !== this.generation) {
      return;
    }
    this.queueStates();
    await this.flush();
    if (generation !== this.generation) {
      return;
    }
    await this.publishBadge();
    if (generation !== this.generation) {
      return;
    }
    await this.updateStatus();
  }

  async flush() {
    await this.publisher
      .flush()
      .catch((err) => this.logger.warn(`Sending to Gladys failed: ${err.message}`));
  }

  /** The device, once the charger answered with an identity that matches its serial number. */
  async publishDevices() {
    const values = this.unit.values;
    if (this.unit.online !== true || !values?.serial) {
      return;
    }
    const devices = [
      buildDevice(this.gladys, {
        serial: values.serial,
        model: values.model,
        firmware: values.firmware,
        language: this.config.language,
        ceiling: this.ceilingFor(),
      }),
    ];
    const json = JSON.stringify(devices);
    if (json === this.published) {
      return;
    }
    try {
      await this.gladys.publishDiscoveredDevices(devices);
      this.published = json;
    } catch (err) {
      this.logger.warn(`Publishing the discovered devices failed: ${err.message}`);
    }
  }

  createdFeatures(serial = this.serial) {
    return new Set((this.createdDevice(serial)?.features ?? []).map((f) => f?.external_id));
  }

  /** Pushes the given values (only these) to the created features of `serial`. */
  queueValues(values, serial, created = this.createdFeatures(serial), at = this.mono()) {
    if (!serial) return;
    const states = deviceStates(idsOf(this.gladys, serial), values, {
      ceiling: this.ceilingFor(),
    });
    for (const { device_feature_external_id: id, ...value } of states) {
      if (created.has(id)) {
        this.publisher.push(id, value, at);
      }
    }
  }

  /** The last values, only when recent (never an old read republished as new). */
  queueStates(created) {
    const u = this.unit;
    if (u.online === true && u.values && this.mono() - u.readAt <= TIMINGS.freshFor) {
      this.queueValues(u.values, u.values.serial, created, u.readAt);
    }
  }

  async publishBadge() {
    const online = this.unit.online;
    if (online === undefined && this.target()) {
      return;
    }
    const current = this.serial ? idsOf(this.gladys, this.serial).device : undefined;
    const entries = this.createdDevices().map((d) => ({
      external_id: d.external_id,
      transport:
        online === true && d.external_id === current
          ? DEVICE_TRANSPORTS.LOCAL
          : DEVICE_TRANSPORTS.UNREACHABLE,
    }));
    if (entries.length === 0) {
      return;
    }
    const json = JSON.stringify(entries);
    if (json === this.badge) {
      return;
    }
    try {
      await this.gladys.publishTransports(entries);
      this.badge = json;
    } catch (err) {
      this.logger.warn(`Transport badge failed: ${err.message}`);
    }
  }

  /** A device was created (or updated): send its recent values at once. */
  async deviceCreated(device) {
    this.badge = undefined;
    const created = this.createdFeatures();
    for (const f of device?.features ?? []) {
      created.add(f?.external_id);
    }
    this.queueStates(created);
    await this.flush();
    await this.publishBadge();
  }

  async deviceDeleted(device) {
    this.badge = undefined;
    if (typeof device?.external_id === 'string') {
      this.publisher.forget(device.external_id);
    }
  }

  /** The Discovery tab asks for a scan: the device sent again (no read). */
  async scan() {
    this.published = undefined;
    await this.publishDevices();
  }

  // --- Configuration button ------------------------------------------------------

  /** A read now, unless the last one is more recent than the interval (then its result). */
  async testConnection() {
    if (!this.target()) {
      return this.status();
    }
    const u = this.unit;
    if (u.running) {
      await u.running;
      return this.status();
    }
    if (this.mono() < this.due) {
      const waited = T.waiting(age(this.due - this.mono()));
      return Number.isFinite(this.lastAttemptAt) && u.online !== undefined
        ? join(join(this.status(), T.lastRead(age(this.mono() - this.lastAttemptAt))), waited)
        : waited;
    }
    this.clearTimer();
    await this.tick();
    return this.status();
  }

  // --- Commands --------------------------------------------------------------------

  refusal(text) {
    return new Refusal(word(text, this.config.language));
  }

  /** The value of a command, checked strictly (bounds that need no read). */
  parseValue(role, value) {
    if (role === R.START) {
      if (value !== PRESSED && value !== String(PRESSED)) {
        throw this.refusal(ERRORS.badValue);
      }
      return PRESSED;
    }
    const number =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d{1,2}$/.test(value)
          ? Number(value)
          : undefined;
    if (!Number.isInteger(number)) {
      throw this.refusal(ERRORS.badNumber);
    }
    if (number < CURRENT.min || number > this.config.maxCurrent) {
      throw this.refusal(ERRORS.outOfBounds(CURRENT.min, this.config.maxCurrent));
    }
    return number;
  }

  async setValue(_device, feature, value) {
    // The deadlines count from the arrival of the command, before any wait.
    const received = this.mono();
    const parsed = parseFeatureId(feature?.external_id);
    if (!parsed || ![R.STOP, R.START, R.SET_CURRENT].includes(parsed.role)) {
      throw this.refusal(ERRORS.readOnly);
    }
    if (parsed.role === R.STOP) {
      // The stop: never held back by its value, the option, a read or the serial; before
      // the configuration is read (Gladys unreachable), to the charger of the last read.
      if (!this.configRead && !this.target()) {
        // /data holds the charger of the last read (loaded once, 2 s at most).
        await this.loadMemory();
      }
      const target =
        this.target() ?? (this.configRead ? undefined : (this.memory.target ?? undefined));
      if (!target) {
        throw this.refusal(ERRORS.noHost);
      }
      return this.protect(received, target);
    }
    const asked = this.parseValue(parsed.role, value);
    if (!this.config.allowCommands) {
      throw this.refusal(ERRORS.disabled);
    }
    if (!this.target()) {
      throw this.refusal(ERRORS.noHost);
    }
    if (this.stops.length > 0 || this.stopWorker) {
      // A start or a current under a stop under way: refused meanwhile.
      throw this.refusal(ERRORS.stopRunning);
    }
    if (this.queue.length >= LIMITS.queue) {
      throw this.refusal(ERRORS.busy);
    }
    return this.enqueue({ role: parsed.role, serial: parsed.serial, asked }, received);
  }

  /**
   * Queues a command; answers by 3.5 s after its arrival: its outcome, or,
   * when it is still waiting its turn or its answer, what is known then (it
   * goes on in the background).
   */
  async enqueue(plan, received) {
    const job = {
      plan,
      received,
      seq: this.protectSeq,
      generation: this.generation,
      target: this.target(),
      state: { written: false, sent: [] },
    };
    job.done = new Promise((resolve) => {
      job.resolve = resolve;
    });
    this.queue.push(job);
    this.runQueue();
    const answerIn = Math.max(0, received + TIMINGS.commandAnswerBy - this.mono());
    let timer;
    const outcome = await new Promise((resolve) => {
      timer = this.timers.setTimeout(() => resolve({ late: true }), answerIn);
      job.done.then(resolve);
    });
    this.timers.clearTimeout(timer);
    if (outcome.late) {
      job.done.then((o) => {
        if (o.error) {
          this.logger.warn(`NexBlue: ${plan.role} after the ack: ${o.error.message}`);
        }
      });
      if (!job.state.written) {
        throw this.refusal(ERRORS.queued);
      }
      throw this.refusal(ERRORS.sentUnconfirmed(word(ERRORS.noAnswerYet, this.config.language)));
    }
    if (outcome.error) {
      throw outcome.error;
    }
    return undefined;
  }

  /** The worker of the commands: one session, the jobs one after the other. */
  runQueue() {
    if (this.worker) {
      return;
    }
    this.reserved += 1;
    this.worker = (async () => {
      try {
        while (this.queue.length > 0) {
          // The stops first, all of them.
          while (this.stopWorker) {
            await this.stopWorker;
          }
          await this.takeLine(['read', 'check']);
          if (this.queue.length === 0) break;
          const job = this.queue[0];
          if (!sameTarget(job.target, this.target()) || job.generation !== this.generation) {
            this.queue.shift();
            job.resolve({ error: this.refusal(ERRORS.configChanged) });
            continue;
          }
          try {
            await this.useLine(
              'command',
              job.target,
              TIMINGS.commandConnectMax,
              (session) => this.drain(session, job.target),
              // Checked right before the line is taken: a stop arrived meanwhile goes first.
              { yieldTo: () => this.stops.length > 0 || Boolean(this.stopWorker) },
            );
          } catch (err) {
            if (err.yielded) {
              continue;
            }
            // The connection failed or was taken: the job in front answers it.
            const front = this.queue[0];
            if (front && front === job && !job.started) {
              this.queue.shift();
              job.resolve({ error: this.commandError(err, job) });
            }
          }
        }
      } finally {
        this.reserved -= 1;
        this.worker = undefined;
      }
    })();
  }

  /** Runs the queued jobs for `target` on one session. */
  async drain(session, target) {
    while (this.queue.length > 0) {
      if (this.stops.length > 0) {
        // A stop waits: the session ends, the stop goes, the queue after it.
        return;
      }
      const job = this.queue[0];
      if (!sameTarget(job.target, target)) {
        return;
      }
      this.queue.shift();
      job.started = true;
      let outcome;
      try {
        await this.commandSession(session, job);
        outcome = {};
      } catch (err) {
        outcome = { error: this.commandError(err, job) };
        if ((!(err instanceof Refusal) || err.sessionDead) && !err?.beforeSend) {
          // The session failed: the next jobs open a new one.
          job.resolve(outcome);
          return;
        }
      }
      job.resolve(outcome);
    }
  }

  /** The answer to Gladys of a command that did not end confirmed. */
  commandError(err, job) {
    const { plan, state } = job;
    if (err?.beforeSend && state.written) {
      // An earlier write of the same command left: never "not sent".
      this.followUp();
      return this.refusal(ERRORS.sentUnconfirmed(err.message));
    }
    if (err instanceof Refusal || err?.beforeSend) {
      return err;
    }
    const reason = errorReason(err);
    if (!state.written) {
      this.logger.warn(`NexBlue: command NOT sent (${plan.role}): ${reason}`);
      if (err?.kind === ERROR_KINDS.LATE) {
        return this.refusal(ERRORS.tooSlow);
      }
      if (err?.kind === ERROR_KINDS.ABORTED) {
        return this.refusal(
          job.seq !== this.protectSeq ? ERRORS.protectMeanwhile : ERRORS.configChanged,
        );
      }
      return this.refusal(ERRORS.notSent(reason));
    }
    if (state.refused) {
      this.logger.warn(`NexBlue: command refused by the charger (${plan.role}): ${reason}`);
      this.followUp();
      return this.refusal(ERRORS.refused(reason));
    }
    this.followUp();
    this.logger.warn(`NexBlue: command sent, NOT confirmed (${plan.role}): ${reason}`);
    return this.refusal(ERRORS.sentUnconfirmed(reason));
  }

  /** The checks before every write, on the latest configuration. */
  checkCommand(job) {
    if (!this.config.allowCommands) {
      throw this.refusal(ERRORS.disabled);
    }
    if (job.generation !== this.generation || !sameTarget(job.target, this.target())) {
      throw this.refusal(ERRORS.configChanged);
    }
    if (job.seq !== this.protectSeq || this.stops.length > 0 || this.stopWorker) {
      throw this.refusal(ERRORS.protectMeanwhile);
    }
  }

  /** Reads now in the session; a failure is a refusal (nothing sent), the session dead unless refused. */
  async freshRead(session, keys, timeoutMs) {
    try {
      return await this.readValues(session, keys, { timeoutMs });
    } catch (err) {
      if (err.kind === ERROR_KINDS.ABORTED) {
        throw err;
      }
      const refusal = this.refusal(ERRORS.unknownState(errorReason(err)));
      if (err.kind !== ERROR_KINDS.REFUSED) {
        refusal.sessionDead = true;
      }
      throw refusal;
    }
  }

  async commandSession(session, job) {
    const { plan, state } = job;
    // A queued command starts within 15 s of its arrival, or never.
    const startBy = job.received + TIMINGS.queueWindow;
    const left = () => startBy - this.mono();
    if (left() < TIMINGS.commandMinRead) {
      throw this.refusal(ERRORS.tooSlow);
    }
    this.checkCommand(job);
    const readMs = Math.min(TIMINGS.commandReadMax, left());
    if (readMs < TIMINGS.commandMinRead) {
      throw this.refusal(ERRORS.tooSlow);
    }
    // The serial number, the order, IF_START and the limit, read now in this session.
    const keys =
      plan.role === R.SET_CURRENT ? ['identity', 'control', 'meter'] : ['identity', 'control'];
    const fresh = await this.freshRead(session, keys, readMs);
    if (!fresh.serial) {
      throw this.refusal(ERRORS.unknownIdentity);
    }
    if (fresh.serial !== plan.serial) {
      throw this.refusal(ERRORS.otherDevice);
    }
    this.checkCommand(job);
    this.noteValues(fresh, job.target);
    // A stop held for this charger (sent, not seen applied yet): never "already done"
    // without writing; a start that leaves lets that stop go.
    const stopHeld = Boolean(this.guardOf(job.target));
    let request;
    let value;
    if (plan.role === R.START) {
      if (fresh.ifStart === undefined) {
        throw this.refusal(ERRORS.unknownValue);
      }
      if (fresh.ifStart === IF_START.START && !stopHeld) {
        this.logger.info('NexBlue: start: IF_START already 1, nothing sent');
        return;
      }
      value = IF_START.START;
      request = startRequest(value);
    } else {
      if (!this.order) {
        throw this.refusal(ERRORS.noOrder);
      }
      // Written only in the order the Date of this same session gave.
      const order = this.writeOrder(session);
      if (!order) {
        throw this.refusal(ERRORS.orderUnsure);
      }
      const ceiling = this.writeCeiling(fresh);
      if (ceiling === undefined) {
        throw this.refusal(ERRORS.unknownMaximum);
      }
      if (plan.asked < CURRENT.min || plan.asked > ceiling) {
        throw this.refusal(ERRORS.outOfBounds(CURRENT.min, ceiling));
      }
      // Always written, even when equal: the write itself keeps Modbus control alive.
      value = plan.asked;
      request = currentRequest(value, order);
    }
    const sendBy = this.mono() + TIMINGS.commandMinSend + TIMINGS.commandMinRead;
    this.logger.info(`NexBlue: ${plan.role} (${value})`);
    let echo;
    try {
      echo = await session.request(request, {
        timeoutMs: TIMINGS.requestTimeout,
        startBy: Math.min(sendBy, startBy + TIMINGS.commandMinSend),
        beforeSend: () => {
          // The option, the configuration and a stop, right before the write.
          this.checkCommand(job);
          // The write that leaves counts: never "not sent" after it.
          state.written = true;
          this.lastSentAt = this.mono();
          if (plan.role === R.START) {
            // A newer start left: an older stop is never written again after it.
            this.dropStopGuard(this.guardOf(job.target), 'a newer start was sent');
          } else {
            // The limit asked, written again from now on (the charger may have applied it).
            this.startHeartbeat(plan.serial, value);
          }
        },
      });
    } catch (err) {
      if (err.kind === ERROR_KINDS.REFUSED && NOT_APPLIED_EXCEPTIONS.has(err.code)) {
        state.refused = true;
        if (plan.role === R.SET_CURRENT && this.heartbeat?.amps === value) {
          this.endHeartbeat('refused by the charger');
        }
      }
      throw err;
    }
    if (!isWriteEcho(request, echo)) {
      session.fail(new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write'));
      throw new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write', { sent: true });
    }
    // Confirmed only by the value read back equal to the value asked.
    const back = await this.readValues(session, ['control'], { timeoutMs: TIMINGS.requestTimeout });
    this.noteValues(back, job.target);
    const confirmed =
      plan.role === R.START
        ? back.ifStart === value
        : back.currentLimit !== undefined &&
          Math.abs(back.currentLimit - value) <= CURRENT_TOLERANCE;
    if (!confirmed) {
      throw new ModbusError(
        ERROR_KINDS.PROTOCOL,
        word(ERRORS.readBackDiffers, this.config.language),
        { sent: true },
      );
    }
    this.followUp();
    this.logger.info(`NexBlue: ${plan.role} confirmed by the charger`);
  }

  /** Values a command or a stop read: in memory and to Gladys in the background. */
  noteValues(values, target) {
    const u = this.unit;
    if (sameTarget(target, this.target())) {
      this.updateHeartbeat(values);
    }
    // Only the charger of the configuration: a stop held for an old address shows nothing.
    if (u.online !== true || !u.values || !sameTarget(target, this.target())) {
      return;
    }
    const copy = {};
    for (const key of [
      'currentLimit',
      'fallbackLimit',
      'fallbackTimeout',
      'ifStart',
      R.CURRENT_LIMIT,
      R.STOPPED,
    ]) {
      if (values[key] !== undefined) copy[key] = values[key];
    }
    if (Object.keys(copy).length === 0) return;
    Object.assign(u.values, copy);
    if (u.raw) Object.assign(u.raw, copy);
    this.queueValues(copy, u.values.serial);
    this.flush().catch(() => {});
  }

  // --- The stop (protective) ----------------------------------------------------

  /**
   * The stop clicked: queued before anything (it ends a read, a command or a
   * check on the line), answered by 3.5 s after the click.
   */
  async protect(received, target) {
    // Every command that arrived before this stop and has not left gives way.
    this.protectSeq += 1;
    const job = this.queueStop({ target, received });
    const answerIn = Math.max(0, received + TIMINGS.commandAnswerBy - this.mono());
    let timer;
    const outcome = await new Promise((resolve) => {
      timer = this.timers.setTimeout(() => resolve({ late: true }), answerIn);
      job.done.then(resolve);
    });
    this.timers.clearTimeout(timer);
    if (outcome.late) {
      if (!job.state.written) {
        throw this.refusal(ERRORS.stopPending);
      }
      throw this.refusal(ERRORS.sentUnconfirmed(word(ERRORS.noAnswerYet, this.config.language)));
    }
    if (outcome.error) {
      throw outcome.error;
    }
    return undefined;
  }

  /**
   * Queues a stop: in the order of the clicks. A click for the same target
   * still waiting is joined. The poll, a command or a check on the line is
   * ended at once (synchronously).
   */
  queueStop({ target, received, fromBoot = false }) {
    let job = this.stops.find((j) => !j.running && sameTarget(j.target, target));
    if (job) {
      return job;
    }
    job = { target, received, fromBoot, state: { written: false } };
    job.done = new Promise((resolve) => {
      job.resolve = resolve;
    });
    this.stops.push(job);
    if (this.active && this.active.kind !== 'protect') {
      this.active.abort('line taken');
    }
    this.runStops();
    return job;
  }

  /** The worker of the stops: before anything else on the line. */
  runStops() {
    if (this.stopWorker) {
      return;
    }
    this.reserved += 1;
    this.stopWorker = (async () => {
      try {
        while (this.stops.length > 0) {
          const job = this.stops[0];
          job.running = true;
          try {
            await this.sendStop(job);
          } catch (err) {
            this.logger.warn(`NexBlue: stop failed: ${err.message}`);
            job.resolve({ error: this.refusal(ERRORS.notSent(errorReason(err))) });
          }
          this.stops.shift();
        }
      } finally {
        this.reserved -= 1;
        this.stopWorker = undefined;
        if (this.queue.length > 0) this.runQueue();
      }
    })();
  }

  newStopGuard(target, from) {
    return {
      target,
      from,
      since: this.now(),
      written: false,
      sentAt: undefined,
      other: undefined,
      timer: undefined,
    };
  }

  /**
   * What an IF_START read says of the stop: 'done' (the stop shows), 'wait'
   * (the charger had no time yet), 'confirm' (another value set elsewhere,
   * read once: read again before letting go, nothing written), 'drop' (that
   * other value read twice in a row) or 'resend' (the value of before, an
   * unknown value, or nothing read: written over, in doubt). When the value
   * of before is unknown, the first value read after the stop was written is
   * taken as that value. Until the stop was written in this run (after
   * `from` was read in the same session), never 'confirm' nor 'drop': a value
   * of before unknown or stale is never "changed elsewhere".
   *
   * 'drop' cannot happen today: `interpret` (src/model.js) gives IF_START only
   * as 0 or 1, 0 is 'done' and 1 is the value of before (or becomes it), any
   * other value read is unknown ('resend'). So a stop is let go only on 0
   * read or a newer Start sent (as the docs say); the branch stays for a map
   * where IF_START would take a third value set elsewhere.
   */
  decideStop(stop, limit, readStartedAt) {
    if (stoppedRead(limit)) {
      return 'done';
    }
    if (!stop.written) {
      stop.other = undefined;
      return 'resend';
    }
    if (stop.sentAt !== undefined && readStartedAt < stop.sentAt + TIMINGS.applyDelay) {
      return 'wait';
    }
    if (!Number.isInteger(limit)) {
      stop.other = undefined;
      return 'resend';
    }
    if (stop.from === undefined) {
      stop.from = limit;
    }
    if (limit === stop.from) {
      stop.other = undefined;
      return 'resend';
    }
    if (stop.other === limit) {
      return 'drop';
    }
    stop.other = limit;
    return 'confirm';
  }

  /**
   * One stop: one write of IF_START (1006) = 0 without a read first, then the read back
   * that alone confirms it. A refused connection, a closed connection, a
   * timeout or a wrong answer is tried again every 250 ms until 3 s after
   * the click (the write is idempotent). Not confirmed: kept (in /data) and
   * checked every 15 s. Nothing waits on /data longer than 200 ms here: the
   * next check is armed before any save.
   */
  async sendStop(job) {
    const { target, state } = job;
    const retryUntil = Math.max(job.received, this.mono()) + TIMINGS.commandSendBy;
    // One stop held per charger: a stop to another address never lets this one go.
    let guard = this.guardOf(target);
    if (!guard) {
      guard = this.newStopGuard(target, undefined);
      this.stopGuards.set(targetKey(target), guard);
    }
    if (!job.fromBoot) {
      guard.since = this.now();
    }
    guard.other = undefined;
    // In /data before the first byte, so a restart writes it again; a save that fails or
    // hangs never holds the stop back (200 ms at most).
    await bounded(
      this.persistStop().catch(() => false),
      TIMINGS.stopSaveWait,
      this.timers,
      false,
    );
    let back;
    const attempt = async (session) => {
      const request = startRequest(IF_START.STOP);
      const echo = await session.request(request, {
        timeoutMs: Math.max(250, Math.min(TIMINGS.requestTimeout, retryUntil - this.mono())),
        beforeSend: () => {
          state.written = true;
          const at = this.mono();
          this.lastSentAt = at;
          if (this.alive(guard)) {
            guard.written = true;
            guard.sentAt = at;
            // The value it replaces is read after the write, in this session (never a poll's).
            guard.from = undefined;
            guard.other = undefined;
          }
        },
      });
      if (!isWriteEcho(request, echo)) {
        session.fail(new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write'));
        throw new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write', { sent: true });
      }
      back = await this.readValues(session, ['control']);
      const limit = back.ifStart;
      if (this.alive(guard) && Number.isInteger(limit) && !stoppedRead(limit)) {
        // Still running right after the write: the value it replaces (never "changed elsewhere").
        guard.from = limit;
      }
    };
    const AGAIN = [ERROR_KINDS.CLOSED, ERROR_KINDS.TIMEOUT, ERROR_KINDS.PROTOCOL];
    let failure;
    this.logger.info('NexBlue: stop (IF_START = 0)');
    for (;;) {
      try {
        await this.useLine('protect', target, TIMINGS.connectTimeout, attempt, { retryUntil });
        failure = undefined;
        break;
      } catch (err) {
        failure = err;
        if (!AGAIN.includes(err?.kind) || this.mono() + TIMINGS.connectRetry >= retryUntil) {
          break;
        }
        await new Promise((resolve) => this.timers.setTimeout(resolve, TIMINGS.connectRetry));
      }
    }
    const confirmed = back !== undefined && stoppedRead(back.ifStart);
    if (confirmed) {
      this.stopRefused = false;
    } else if (failure?.kind === ERROR_KINDS.REFUSED && NOT_APPLIED_EXCEPTIONS.has(failure.code)) {
      this.stopRefused = true;
    }
    if (this.alive(guard)) {
      if (confirmed) {
        this.dropStopGuard(guard, 'applied');
      } else {
        // Armed first: a stuck /data never holds the next check.
        this.armStopCheck(guard);
        this.persistStop().catch(() => {});
      }
    }
    if (state.written) {
      // The reads that follow publish IF_START (with the identity read again).
      this.followUp();
    }
    if (back) this.noteValues(back, target);
    let result;
    if (confirmed) {
      this.logger.info('NexBlue: stop confirmed by the charger');
      result = {};
    } else if (failure) {
      const reason = errorReason(failure);
      this.logger.warn(`NexBlue: stop failed (${reason})`);
      if (!state.written) {
        result = { error: this.refusal(ERRORS.stopPending) };
      } else if (failure.kind === ERROR_KINDS.REFUSED && NOT_APPLIED_EXCEPTIONS.has(failure.code)) {
        result = { error: this.refusal(ERRORS.stopRefused(reason)) };
      } else {
        result = { error: this.refusal(ERRORS.sentUnconfirmed(reason)) };
      }
    } else {
      result = {
        error: this.refusal(
          ERRORS.sentUnconfirmed(word(ERRORS.readBackDiffers, this.config.language)),
        ),
      };
    }
    job.resolve(result);
  }

  /** Whether a click or a command waits or runs: a check gives way to them (they are newer). */
  checkMustYield() {
    return (
      this.stops.length > 0 ||
      Boolean(this.stopWorker) ||
      this.queue.length > 0 ||
      Boolean(this.worker)
    );
  }

  /**
   * The periodic check of the stop: reads IF_START, then writes the stop
   * again only when `decideStop` says so. Never ends another session: it
   * waits for the line, and gives its turn up (tried again a second later)
   * to a click or a command waiting or running; a click ends it. Right
   * before its write, it gives way again if a click or a command arrived.
   */
  async runCheck(guard) {
    if (!this.alive(guard)) return;
    if (this.checkMustYield() || this.checking) {
      this.armStopCheck(guard, TIMINGS.checkYield);
      return;
    }
    const outcome = { decision: undefined, back: undefined, written: false, yielded: false };
    this.checking = true;
    try {
      await this.useLine(
        'check',
        guard.target,
        TIMINGS.connectTimeout,
        async (session) => {
          const startedAt = this.mono();
          let value;
          try {
            value = await this.readValues(session, ['control']);
          } catch (err) {
            if (err.kind === ERROR_KINDS.ABORTED) throw err;
            // A value that cannot be read: written over, in doubt (the write is the stop).
            value = undefined;
            if (err.kind !== ERROR_KINDS.REFUSED) throw err;
          }
          if (!this.alive(guard)) return;
          outcome.back = value;
          outcome.decision = this.decideStop(guard, value?.ifStart, startedAt);
          if (outcome.decision !== 'resend') return;
          const request = startRequest(IF_START.STOP);
          const echo = await session.request(request, {
            timeoutMs: TIMINGS.requestTimeout,
            beforeSend: () => {
              if (this.checkMustYield() || !this.alive(guard)) {
                throw Object.assign(new Error('a newer click or command'), { yielded: true });
              }
              this.logger.warn('NexBlue: still not stopped after a stop: written again');
              outcome.written = true;
              if (!guard.written) {
                // First write of this stop: the value it replaces is the one read just now.
                const read = value?.ifStart;
                guard.from = Number.isInteger(read) && !stoppedRead(read) ? read : undefined;
              }
              guard.other = undefined;
              guard.written = true;
              guard.sentAt = this.mono();
              this.lastSentAt = guard.sentAt;
            },
          });
          if (!isWriteEcho(request, echo)) {
            session.fail(new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write'));
            throw new ModbusError(ERROR_KINDS.PROTOCOL, 'not the echo of the write', {
              sent: true,
            });
          }
          outcome.back = await this.readValues(session, ['control']);
        },
        { yieldTo: () => this.checkMustYield() },
      );
    } catch (err) {
      if (err?.yielded) {
        // Gave its turn to a click or a command: tried again a second later.
        outcome.yielded = true;
      } else if (err?.kind === ERROR_KINDS.REFUSED && NOT_APPLIED_EXCEPTIONS.has(err.code)) {
        this.stopRefused = true;
        this.logger.warn(`NexBlue: the charger refused the stop (${errorReason(err)})`);
      } else if (err?.kind !== ERROR_KINDS.ABORTED) {
        this.logger.warn(`NexBlue: check of the stop failed (${errorReason(err)})`);
      }
    } finally {
      this.checking = false;
    }
    if (!this.alive(guard)) return;
    if (outcome.written || outcome.decision === 'done') {
      // The value shown changed (or will): read again soon, with the identity.
      this.followUp();
    }
    if (outcome.back) this.noteValues(outcome.back, guard.target);
    const limit = outcome.back?.ifStart;
    if (outcome.decision === 'done' || stoppedRead(limit)) {
      this.dropStopGuard(guard, 'applied');
    } else if (outcome.decision === 'drop') {
      this.logger.info('NexBlue: IF_START set again after the stop (not by Gladys): let go');
      this.dropStopGuard(guard, 'changed elsewhere');
    } else {
      // Armed first: a stuck /data never holds the next check (a turn given up: 1 s).
      this.armStopCheck(
        guard,
        outcome.decision === 'confirm'
          ? TIMINGS.holdConfirm
          : outcome.yielded
            ? TIMINGS.checkYield
            : undefined,
      );
      this.persistStop().catch(() => {});
    }
  }

  dropStopGuard(guard, reason) {
    if (!this.alive(guard)) return;
    if (guard.timer) this.timers.clearTimeout(guard.timer);
    this.stopGuards.delete(targetKey(guard.target));
    this.logger.debug(`NexBlue: stop let go (${reason})`);
    this.persistStop().catch(() => {});
    this.lastStatus = undefined;
    this.updateStatus().catch(() => {});
  }

  /** The next check of a stop: every 15 s, whatever the refresh interval and the failures. */
  armStopCheck(guard, delay = TIMINGS.stopRetry) {
    if (!this.alive(guard) || this.closed) return;
    if (guard.timer) this.timers.clearTimeout(guard.timer);
    guard.timer = this.timers.setTimeout(() => {
      guard.timer = undefined;
      if (!this.alive(guard)) return;
      this.runCheck(guard).catch((err) => this.logger.warn(`NexBlue: check: ${err.message}`));
    }, delay);
  }

  /**
   * A poll read through the stop: it ends it ('done', 'drop') or brings its
   * next check closer ('confirm'); the writing is the job of the checks.
   */
  observe(values, readStartedAt) {
    const stop = this.guardOf(this.target());
    if (!stop) {
      return;
    }
    const decision = this.decideStop(stop, values.ifStart, readStartedAt);
    if (decision === 'done') {
      this.dropStopGuard(stop, 'applied');
    } else if (decision === 'drop') {
      this.logger.info('NexBlue: IF_START set again after the stop (not by Gladys): let go');
      this.dropStopGuard(stop, 'changed elsewhere');
    } else if (decision === 'confirm') {
      this.armStopCheck(stop, TIMINGS.holdConfirm);
    } else if (!stop.written) {
      // The charger answers again and the stop never left: written now, by a check.
      this.armStopCheck(stop, 0);
    } else {
      this.persistStop().catch(() => {});
    }
  }

  /**
   * Spaced reads after a command: its effect, then a check. One series
   * pending at a time (a scene pressing in a loop never multiplies them).
   */
  followUp() {
    const generation = this.generation;
    const u = this.unit;
    for (const handle of u.followUps) {
      this.timers.clearTimeout(handle);
    }
    u.followUps.clear();
    if (this.closed) return;
    for (const delay of TIMINGS.followUps) {
      const handle = this.timers.setTimeout(() => {
        u.followUps.delete(handle);
        if (generation === this.generation && u === this.unit) {
          Promise.resolve(u.running)
            .then(() => this.tick())
            .catch(() => this.logger.error('NexBlue refresh failed'));
        }
      }, delay);
      u.followUps.add(handle);
    }
  }
}
