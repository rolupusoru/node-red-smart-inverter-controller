# AGENTS.md

## Mission

This repository contains a Node-RED + Home Assistant smart inverter controller for a Deye inverter, Solcast forecast planning, battery charge scheduling, grid-voltage export protection, work-mode switching, and compact telemetry storage.

## How to work in this repo

1. Treat `flows/flows.json` as the deployable Node-RED artifact.
2. Treat `src/node-red/functions/*.js` as the reviewable/editable source for Function node logic.
3. After modifying any function file, run `npm run sync:functions` to write it back into `flows/flows.json`.
4. Run `npm test` before proposing a commit.
5. Do not invent Home Assistant entity names. Use the documented entities in `docs/entities.md` unless the user explicitly provides new ones.
6. Preserve Node-RED Function node semantics: `msg`, `node`, `context`, `flow`, `global`, `setTimeout`, and top-level `return` are runtime globals.
7. Prefer small patches with clear reasoning over large rewrites.
8. Keep comments ASCII-safe unless the user asks otherwise.
9. Do not create a second Modbus client for Deye flows; when Modbus is needed, reference existing client node id `51b637fd6c432e9a`.

## Project priorities

1. Protect against grid over-voltage export disconnects.
2. Keep enough battery headroom to absorb peak solar export pressure.
3. Charge battery to full before the configured full-by time when forecast makes that feasible.
4. Use detailed Solcast interval energy, not a crude flat average, for battery schedule current shaping.
5. Resist external inverter setting drift by comparing desired state with inverter readback and reapplying only with throttling/grace windows.
6. Preserve deterministic telemetry logging and descriptor compatibility.

## Testing expectations

Run:

```bash
npm test
```

This validates JSON, confirms extracted functions match flow node ids, and reports inventory. It does not emulate a full Node-RED runtime.

## Review expectations

When reviewing changes, check:

- Function version/comment headers were updated where appropriate.
- Control output topics/payload shapes did not accidentally change.
- Node-RED flow importability is preserved.
- Battery current units are amps, power is watts, energy is kWh.
- Grid power sign convention is preserved: negative means export, positive means import.
- Battery current/power sign convention is preserved: negative means charging, positive means discharging.
