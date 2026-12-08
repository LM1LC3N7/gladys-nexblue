# Third-party notices

This integration is licensed under the Apache License 2.0 (see `LICENSE`).
The register map comes from the manufacturer's own page; the code comes from
other Gladys integrations of the same author, adapted as described below.

## NexBlue Modbus documentation

"NexBlue Modbus Documentation", published by NexBlue on
<https://nexblue.com/pages/nexblue-modbus-technical-doc> (read on
2026-12-03, "all rights reserved"). The register addresses, function codes,
types, units and meanings of `src/constants.js` and `src/model.js` are read
there: only the documented protocol is spoken, no text of the page is
reproduced.

## gladys-mennekes-amtron, gladys-p1-monitor and gladys-solakon

<https://github.com/LM1LC3N7/gladys-mennekes-amtron> (commit 3c5ff50: the
structure of `src/app.js` with its line, stop, commands and checks,
`src/store.js`, `src/publisher.js`, `src/i18n.js`, `src/devices.js`,
`src/config.js`, the tests), <https://github.com/LM1LC3N7/gladys-p1-monitor>
(`src/guard.js`, commit c0dd76c) and
<https://github.com/LM1LC3N7/gladys-solakon> (`src/modbus/client.js`, commit
718b315), and `test/kit/` from gladys-testkit: Gladys integrations of the same
author, Apache License 2.0 (the `LICENSE` of this repository). The guard of
the energy index and the Modbus TCP session are taken as is; the rest is
adapted to the NexBlue map (input and holding registers, FLOAT32 values in the
order found on the charger, IF_START for the stop and the start, the Current
Limit written again before the Fallback Timeout).

NexBlue and its logo are trademarks of NexBlue Ltd. This integration is unofficial and is not affiliated with, endorsed or sponsored by NexBlue Ltd.
