# gladys-nexblue

[Gladys Assistant](https://gladysassistant.com) external integration for **NexBlue** EV chargers
(Edge 2, Edge Max, Point 2, Delta, Delta Max), through their **Modbus TCP** server on the local
network (port 502, unit id 200, no cloud, no account, no password): status, vehicle plugged in,
error, power, current and voltage per phase, lifetime energy (guarded), energy of the session,
current limit set, fallback applied; **stop** never held back, **start** and the **charging
current** behind an off-by-default option, bounded by the configuration (32 A at most) and by the
maximum the charger gives. **Never tested with a real device. Not affiliated with NexBlue.**
Modbus TCP has no authentication: keep the charger on a trusted network.

User documentation: [docs/en.md](docs/en.md) · [docs/fr.md](docs/fr.md).

## How it works

```
Gladys ⇄ SDK ⇄ src/handlers.js ⇄ src/app.js (NexBlueApp)
                                  ├─ src/modbus/client.js    one Modbus TCP session at a time, bounded MBAP frames
                                  ├─ src/modbus/protocol.js  blocks, word order, requests, bounded writes (pure)
                                  ├─ src/model.js            units, plausible ranges, minimum firmware (pure)
                                  ├─ src/devices.js          the device, its commands and states (pure)
                                  ├─ src/guard.js            energy meter: no 0, no drop, no jump (pure)
                                  ├─ src/publisher.js        states within 300/min
                                  └─ src/store.js            /data/nexblue-state.json
```

- **Reads**: one connection per poll (every 30 s, 10 s – 1 h): input registers (function 4) 0-41
  (identity, firmware, date), 100, 102-137, 400-402, and holding registers (function 3)
  1000-1006, then closed. The test button, Discovery, a reconnection and a restart never read
  sooner than the interval (time kept in `/data` before the read).
- **Word order**: the manufacturer's page contradicts itself; the order is found from the Date
  register (one order only gives a date), kept in `/data`; without it no 32/64-bit value is read
  nor written.
- **Device**: `ext:<selector>:nexblue:<SERIAL>` (frozen rule), the Serial Number of input
  registers 16-27, read first in every session; another serial is another device.
- **Stop** (protective): IF_START (1006) = 0, never behind the option, a read, a command, a backoff,
  the order or the identity; drops every command that arrived before; retried for 3 s; kept in
  `/data` and checked every 15 s, never ended by time: let go on IF_START 0 read, or on a newer
  start sent to that charger; written again at a restart before the configuration is read.
- **Commands** (`allow_commands`, off by default): start (IF_START 1) and the charging current
  (Current Limit 1000-1001, FLOAT32, function 16, 6 A to the ceiling). Fresh read of the serial
  in the same session, write checked again at the protocol layer, echo and read back.
- **Current Limit kept alive**: the charger applies its Fallback Limit when no Current Limit is
  written within its Fallback Timeout (30 s – 30 min); once set from Gladys, it is written again
  with every poll, every third of the timeout counted from the start of each read (10 s at
  least), never above the Max Charging Current (136) read in the same session and only in the
  order its Date gave in that session, until the option is off, 136 drops below it, the limit is
  changed elsewhere or the integration restarts (not kept in `/data`). A 136 unreadable or under
  6 A: no current written.

## Development

```bash
npm install
npm test
npm run lint && npm run format:check
gi ci          # the whole CI locally (VM tooling)
```

Registers: the manufacturer's page "NexBlue Modbus Documentation" (see
`THIRD_PARTY_NOTICES.md`); the code structure from gladys-mennekes-amtron (same author).

## License

Apache-2.0, see [LICENSE](LICENSE).

NexBlue and its logo are trademarks of NexBlue Ltd. This integration is unofficial and is not affiliated with, endorsed or sponsored by NexBlue Ltd.
