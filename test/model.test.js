// -----------------------------------------------------------------------------
// What a read means (pure): units, plausibility, 0 never a measure where it
// means "not available", the states, the bits, the minimum firmware.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLE as R } from '../src/constants.js';
import { firmwareCheck, interpret, serialOf, textOf, versionOf } from '../src/model.js';

test('the meter: W, A, V, kWh; 0 V and a lifetime at 0 are not measures', () => {
  const v = interpret({
    powerTotal: 7360.4,
    currentL1: 16.021,
    currentL2: 0,
    voltageL1: 231.04,
    voltageL2: 0,
    energyTotal: 0,
    sessionEnergy: 5.4321,
  });
  assert.equal(v[R.POWER], 7360);
  assert.equal(v[R.CURRENT_L1], 16.02);
  assert.equal(v[R.CURRENT_L2], 0, '0 A is a real current');
  assert.equal(v[R.VOLTAGE_L1], 231);
  assert.equal(v[R.VOLTAGE_L2], undefined, '0 V: a phase not connected');
  assert.equal(v[R.ENERGY_INDEX], undefined, 'a lifetime at 0 is not available');
  assert.equal(v[R.SESSION_ENERGY], 5.432);
  assert.equal(interpret({ energyTotal: 1234567 })[R.ENERGY_INDEX], 1234.567);
  assert.equal(interpret({ powerTotal: -20 })[R.POWER], 0, 'idle noise');
  assert.equal(interpret({ powerTotal: 90_000 })[R.POWER], undefined);
  assert.equal(interpret({ sessionEnergy: -5 })[R.SESSION_ENERGY], undefined);
});

test('states: the Chargepoint State, plugged, the bits, IF_START and the limit', () => {
  assert.equal(interpret({ state: 2 })[R.STATUS], 'Charging');
  assert.equal(interpret({ state: 9 })[R.STATUS], undefined);
  assert.equal(interpret({ state: 0 })[R.PLUGGED], 0);
  assert.equal(interpret({ state: 4 })[R.PLUGGED], 1);
  assert.equal(interpret({ state: 7 })[R.PLUGGED], undefined, 'unavailable: unknown');
  assert.equal(interpret({ errorBits: 0 })[R.ERROR], 0);
  assert.equal(interpret({ errorBits: 1 << 5 })[R.ERROR], 1);
  assert.equal(interpret({ errorBits: 1 << 13 })[R.ERROR], 0, 'reserved bits ignored');
  assert.equal(interpret({})[R.ERROR], undefined);
  assert.equal(interpret({ waitingBits: 1 << 6 })[R.FALLBACK], 1);
  assert.equal(interpret({ waitingBits: 1 << 2 })[R.FALLBACK], 0);
  assert.equal(interpret({ ifStart: 0 })[R.STOPPED], 1);
  assert.equal(interpret({ ifStart: 1 })[R.STOPPED], 0);
  assert.equal(interpret({ ifStart: 7 })[R.STOPPED], undefined);
  assert.equal(interpret({ currentLimit: 15.99 }).currentLimit, 16);
  assert.equal(interpret({ currentLimit: 900 }).currentLimit, undefined);
  assert.equal(interpret({ fallbackTimeout: 300 }).fallbackTimeout, 300);
  assert.equal(interpret({ fallbackTimeout: 0 }).fallbackTimeout, undefined);
});

test('identity texts and the minimum firmware', () => {
  assert.equal(serialOf('NB2401AB1234'), 'NB2401AB1234');
  assert.equal(serialOf('ab12'), 'AB12');
  assert.equal(serialOf('12 34'), undefined);
  assert.equal(serialOf('../x'), undefined);
  assert.equal(serialOf(1234), undefined);
  assert.equal(textOf('Edge\n'), undefined);
  assert.deepEqual(versionOf('03.09.88'), [3, 9, 88]);
  assert.equal(versionOf('3.9'), undefined);
  assert.deepEqual(firmwareCheck('Edge 2', '03.09.87'), { minimum: '03.09.88', below: true });
  assert.deepEqual(firmwareCheck('Edge 2', '03.09.88'), { minimum: '03.09.88', below: false });
  assert.deepEqual(firmwareCheck('Edge 2', '04.00.19'), { minimum: '03.09.88', below: false });
  assert.deepEqual(firmwareCheck('Delta Max', '03.08.59'), { minimum: '03.08.59', below: false });
  assert.deepEqual(firmwareCheck('Delta', '03.08.10'), { minimum: '03.08.59', below: true });
  assert.equal(firmwareCheck('Edge 2', undefined).below, undefined);
});
