// -----------------------------------------------------------------------------
// What the raw values of a read mean (pure): plausibility ranges, units, the
// codes of the states and the bits of the alarms. A value outside its
// plausible range is unknown, never published; the lifetime energy at 0 is
// unknown ("not available", never a measure of 0); a voltage of 0 V is a
// phase not connected (L2 and L3 of a single-phase charger), not a measure.
//
// Units (manufacturer's page): currents in A, voltages in V, powers in W
// (FLOAT32), the session energy in kWh (FLOAT32), the lifetime energy in Wh
// (UINT64), the Fallback Timeout in s (UINT32).
// -----------------------------------------------------------------------------

import { IF_START, MIN_FIRMWARE, ROLE as R, STATES, WAITING_BITS } from './constants.js';

const within = (value, min, max) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;

const round = (value, digits = 0) => {
  if (value === undefined) return undefined;
  const f = 10 ** digits;
  const r = Math.round(value * f) / f;
  return Object.is(r, -0) ? 0 : r;
};

/** A value that is >= 0 by nature: small negatives (idle noise) read as 0. */
const positive = (value, noise, max, digits = 0) => {
  const v = within(value, -noise, max);
  return v === undefined ? undefined : Math.max(0, round(v, digits));
};

/** A serial number Gladys keys the device on: letters, digits, - and _, 4 to 40, in upper case. */
export function serialOf(text) {
  return typeof text === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(text)
    ? text.toUpperCase()
    : undefined;
}

/** A short printable text (brand, model, firmware), else undefined. */
export const textOf = (text) =>
  typeof text === 'string' && /^[\x20-\x7e]{1,40}$/.test(text)
    ? text.trim() || undefined
    : undefined;

/** A firmware version "03.09.88" as its numbers, else undefined. */
export function versionOf(text) {
  const match = typeof text === 'string' ? /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/**
 * The minimum firmware of the Modbus map for `model` (Delta family:
 * 03.08.59; Edge 2, Edge Max, Point 2 and any other: 03.09.88), and whether
 * `firmware` is below it (undefined when unreadable).
 */
export function firmwareCheck(model, firmware) {
  const minimum = /delta/i.test(model ?? '') ? MIN_FIRMWARE.delta : MIN_FIRMWARE.other;
  const have = versionOf(firmware);
  const need = versionOf(minimum);
  if (!have) return { minimum, below: undefined };
  for (let i = 0; i < 3; i += 1) {
    if (have[i] !== need[i]) return { minimum, below: have[i] < need[i] };
  }
  return { minimum, below: false };
}

/** A current in amperes of a register (0 to 80, one decimal), else undefined. */
const amps = (value) => round(within(value, 0, 80), 1);

/**
 * The values of a read, by key (the feature roles, plus the identity and the
 * raw values the commands and the stop decide on): only those known this time.
 */
export function interpret(raw) {
  const values = {};
  const put = (key, value) => {
    if (value !== undefined) values[key] = value;
  };
  put('serial', serialOf(raw.serial));
  put('brand', textOf(raw.brand));
  put('model', textOf(raw.model));
  put('firmware', textOf(raw.firmware));
  put('connectors', within(raw.connectors, 1, 2));

  if (Number.isInteger(raw.state) && Object.hasOwn(STATES, raw.state)) {
    put('state', raw.state);
    put(R.STATUS, STATES[raw.state]);
    // Preparing to Finishing: a vehicle plugged in; Available: none; the others unknown.
    if (raw.state === 0) put(R.PLUGGED, 0);
    else if (raw.state >= 1 && raw.state <= 5) put(R.PLUGGED, 1);
  }
  if (Number.isInteger(raw.errorBits)) {
    put(R.ERROR, raw.errorBits & 0x0fff ? 1 : 0);
    put('errorBits', raw.errorBits & 0x0fff);
  }
  if (Number.isInteger(raw.warningBits)) put('warningBits', raw.warningBits & 0x07ff);
  if (Number.isInteger(raw.waitingBits)) {
    put('waitingBits', raw.waitingBits & 0x00ff);
    put(R.FALLBACK, raw.waitingBits & WAITING_BITS.FALLBACK ? 1 : 0);
  }

  put(R.POWER, positive(raw.powerTotal, 100, 50_000));
  const phases = [
    [raw.currentL1, raw.voltageL1, R.CURRENT_L1, R.VOLTAGE_L1],
    [raw.currentL2, raw.voltageL2, R.CURRENT_L2, R.VOLTAGE_L2],
    [raw.currentL3, raw.voltageL3, R.CURRENT_L3, R.VOLTAGE_L3],
  ];
  for (const [current, voltage, currentRole, voltageRole] of phases) {
    put(currentRole, positive(current, 1, 80, 2));
    // 0 V: the phase is not connected, not a measure.
    put(voltageRole, round(within(voltage, 50, 500), 1));
  }
  // The lifetime energy (Wh): 0 is "not available", a counter never counts down to 0.
  const wh = within(raw.energyTotal, 1, 2_000_000_000_000);
  put(R.ENERGY_INDEX, wh === undefined ? undefined : round(wh / 1000, 3));
  put(R.SESSION_ENERGY, positive(raw.sessionEnergy, 0.01, 1000, 3));
  put('maxCurrent', amps(raw.maxCurrent));
  put('fallbackCurrent', amps(raw.fallbackCurrent));

  const limit = amps(raw.currentLimit);
  put('currentLimit', limit);
  put(R.CURRENT_LIMIT, limit);
  put('fallbackLimit', amps(raw.fallbackLimit));
  // The page: 30 s to 30 minutes; any other value is unknown (10 s between writes).
  put('fallbackTimeout', within(raw.fallbackTimeout, 30, 1800));
  if (raw.ifStart === IF_START.STOP || raw.ifStart === IF_START.START) {
    put('ifStart', raw.ifStart);
    put(R.STOPPED, raw.ifStart === IF_START.STOP ? 1 : 0);
  }
  return values;
}
