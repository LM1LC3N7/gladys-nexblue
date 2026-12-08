# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.2] - 2026-12-08

### Changed

- Cover: the official logo of NexBlue (with its trademark notice)

## [0.1.1] - 2026-12-03

### Added

- NexBlue chargers (Edge 2, Edge Max, Point 2, Delta, Delta Max) over local Modbus TCP (registers
  of the manufacturer's page): status, connector and charging state, vehicle plugged in, error,
  stopped over Modbus, fallback applied, power, current and voltage per phase, energy meter
  (guarded: never 0, a drop or a jump held until "Accept the held index"), energy of the session,
  current limit set.
- The device keyed on the serial number read over Modbus; the order of the 32-bit values found
  from the date of the charger.
- "Stop charging" (IF_START 0), never held back, kept and checked until the charger shows it.
- "Start charging" and the charging current, off by default, 6 A to 32 A, bounded by the
  configuration and the maximum of the charger; the current set is written again before the
  fallback timeout of the charger.

[Unreleased]: https://github.com/LM1LC3N7/gladys-nexblue/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/LM1LC3N7/gladys-nexblue/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-nexblue/releases/tag/v0.1.1
