# TODO — NexBlue v1

Handoff document: what is done, what was decided, what comes next. Keep it up
to date at the end of every milestone.

## Status

- [x] **Milestone 1 — core** (2026-12-03): one NexBlue charger by address and
      unit id over Modbus TCP (registers of the manufacturer's page "NexBlue
      Modbus Documentation"), one short connection per read, the serial number
      read over Modbus, one device per serial, the order of the 32-bit values
      found from the Date register, states, energy meter through the guard of
      gladys-p1-monitor with the two-click acceptance, "Stop charging" never
      held back (kept in /data, checked every 15 s, written again at a
      restart), "Start charging" and the charging current behind
      `allow_commands` (off), the Current Limit written again within a third
      of the Fallback Timeout, test button, docs en/fr, cover. Tested against
      a simulated charger only (virtual clock, and a real local TCP server on
      the real clock x20).
- [ ] **Milestone 2 — real charger**: run against a real NexBlue (see "To
      check"), turn the answers (anonymized) into fixtures.
- [ ] **Milestone 3 — more**: phase switching (1007; 2 switches per hour, 6 per
      session, 10 min apart at the least), the per-phase powers and angles,
      the warnings bitset as texts, mDNS discovery (`_nexblue_modbus._tcp`).

## Decisions

- Logo/trademark (2026-12-08): official logo (white wordmark, dark card, northeast corner) from the header of https://nexblue.com/ (Group.svg); owner NexBlue Ltd. read in https://nexblue.com/pages/terms-and-conditions (no logo rule).
- **Version 0.1.0** set by hand (package.json, lock, manifest, `docker_image`);
  the Release workflow bumps it afterwards. SDK `^0.16.1` (latest on npm,
  2026-12-03).
- **Code base**: forked from gladys-mennekes-amtron 3c5ff50 (same author,
  Apache-2.0, approved after two reviews): the line, the stop guard and its
  checks, the command queue, /data, the publisher, the guard. The page of
  NexBlue is "all rights reserved": only the protocol is spoken, nothing of it
  is copied (THIRD_PARTY_NOTICES.md).
- **Registers**: input 0-41 (function 4: brand, model, serial, firmware,
  mapping, connectors, date, time), 100, 102-137, 400-402; holding 1000-1006
  (function 3). 138 (Phase Charging) is left out: the page lists the reserved
  range from 137, overlapping it. 42 (time zone, typed UINT16 but signed) and
  44 (hardware version, out of sequence) are not read.
- **Word order**: the page says single registers are big-endian and the
  multi-register values "full little-endian (DCBA)", which contradicts itself.
  The order is detected from the Date register (YYYYMMDD 2020-2099: one order
  only gives a date), kept in /data (`order`) with the serial it was found on
  (`orderSerial`; another serial never uses it). The kept order only shows
  values; a current is written only in the order the Date gave in the same
  session (review r1, I1). Without an order no FLOAT32, UINT32 nor UINT64 is
  read or written, the status says so; the stop (UINT16) and the
  state work. Strings are decoded first byte first whatever the order (the
  serial number is the external id: never dependent on a detection).
- **Writes**: IF_START (1006) with function 6, 0 or 1 only; the Current Limit
  (1000-1001) as a FLOAT32 with function 16 (the page names function 6 for
  "max current setting", which cannot carry two registers), 0 or a whole 6 A
  to 32 A, checked again in `src/modbus/protocol.js`. Gladys never writes 0 A
  from a button (the stop is IF_START), nor the Fallback Limit, the timeout or
  the phase mode.
- **Stop = IF_START 0**, not a Current Limit of 0 A: a 0 A limit would need to
  be written again before the Fallback Timeout, or the charger would charge
  again at its Fallback Limit when Gladys stops. Confirmed by IF_START read
  back 0. Under OCPP control the charger refuses it (the page): the exception
  is shown, the stop kept and written again every 15 s, the status says "OCPP?".
  Brief: "nothing when OCPP controls the charger": no register says OCPP is in
  control, so nothing is decided on it; the charger refuses and the user is
  told.
- **Current Limit kept alive** (brief: "to test and to say"): once set from
  Gladys, written again in every poll session, the interval at most a third of
  the Fallback Timeout read (1004; 10 s at least, 10 s while unknown or outside
  30 s-30 min), counted from the START of each read (review r1, I2), a failed
  read tried again within 5 s, skipped while a stop is held for the charger.
  It ends on the option off, a ceiling below it, a Max Charging Current (136)
  read in its session below it or under 6 A,
  a new address or unit id, another limit read while the fallback bit (402
  bit 6) is clear, a refusal by the charger, and a restart (NOT kept in /data:
  writing a current without a click after a restart was judged worse than the
  documented fallback; docs and status say so). Tested: no fallback over 5
  minutes at a 30 s timeout; the fallback comes once the option is off.
- **Ceiling**: the configured maximum (6-32 A, 16 by default), 32 A, and the
  Max Charging Current (136) read in the same session as the write; 136
  unknown or under 6 A: nothing written, never 32 A by default (review r1, B1).
- **Stop decision `drop`**: unreachable while IF_START is read only as 0 or 1
  (`interpret`); the stop is let go only on 0 read or a newer Start sent.
- **Start**: "already started" (IF_START 1, no stop held): nothing sent.
- **Identity**: the serial of input registers 16-27 (letters, digits, - _, 4
  to 40, upper case); the brand is shown, never checked (its exact text on a
  real charger is unknown). Two connectors (Delta): one device (the map has
  no per-connector value).
- **Firmware**: below 03.09.88 (03.08.59 for a Delta model) named in the
  status, never blocking.
- **No `keywords` nor `countries`** (sold in Norway, Europe, UK); categories
  `vehicles` and `energy`.
- **Energy meter** = lifetime energy (130-133, UINT64 Wh), `energy-sensor/index`,
  guard of gladys-p1-monitor (25 kW of margin).
- **CI**: `.github/workflows/ci.yml` of gladys-mennekes-amtron (with
  `timeout-minutes`), Dockerfile with `npm ci --ignore-scripts`, LICENSE and
  notices in the image.

## To check on a real charger

- The order of the multi-register values (the detection from the Date), and
  that the Date reads YYYYMMDD; the byte order of the strings.
- The exact text of the brand and model registers; the shape of the serial.
- What the charger answers to IF_START under OCPP (exception code) and to a
  Current Limit above its maximum (refused or capped?).
- Whether a Current Limit write of the same value resets the fallback timer,
  what register 1000 reads while the fallback is active, and whether Modbus
  control (and its fallback) starts only at the first write.
- Whether IF_START reads back the value written, and its value after a power
  cycle (the page: holding registers back to their defaults).
- Whether the charger accepts several Modbus clients, and a new connection
  right after Gladys closed one.

## Next patch

- Review r3 minor (`_lots/lot27/reviews/nexblue-r3.md`): the reason of a suspended rewrite shows in raw English in the French status; translate it.
