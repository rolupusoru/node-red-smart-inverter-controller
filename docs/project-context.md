# Project context for Codex

## System overview

This project controls a Deye inverter through Home Assistant and Node-RED. It uses Solcast forecast data, measured PV/load/grid/battery state, and sun timing to decide inverter work mode, export surplus power, and battery maximum charge current.

The current flow export contains 61 Node-RED nodes, including 17 Function nodes, 26 Home Assistant `poll-state` nodes, service-call nodes for inverter setting writes, file nodes for telemetry storage, a join node for payload aggregation, and debug/helper nodes.

## Runtime environment

- Node-RED running with `node-red-contrib-home-assistant-websocket`.
- Home Assistant exposes Deye inverter, battery, grid, load, Solcast, and sun entities.
- Main tab label: `Solar Export Controller`.
- Poll cadence: most sensor reads are every 5 seconds.
- Timezone: Europe/Bucharest.

## Core control philosophy

The controller is not only an export optimizer. Its first job is to avoid inverter/grid disconnection caused by high grid voltage during solar export. Battery charge current is used as an absorber when voltage export pressure appears.

Priority order:

1. Grid voltage protection / export pressure.
2. Battery headroom reservation for forecast peak windows.
3. Battery schedule to reach full by the target time.
4. Export/work-mode optimization.
5. Forecast planning for tomorrow and night discharge recommendations.
6. Telemetry and waste tracking.

## Important constants and assumptions

- Grid voltage average limit: 253 V.
- Release/normal lower voltage band often around 251 V in current functions.
- Inverter battery max charge current hardware ceiling: 185 A.
- Battery full target: 100% SOC.
- Near-full threshold: usually 99% SOC.
- Full-by target: about 2 hours before sunset.
- Planned daytime export ceiling: 7500 W.
- Night/shortage Export First export setting currently: 1800 W.
- Default battery voltage fallback: 53.2 V.

## Sign conventions

- `grid.l1.power < 0`: exporting to grid.
- `grid.l1.power > 0`: importing from grid.
- `battery current < 0`: charging.
- `battery current > 0`: discharging.
- `battery power < 0`: charging.
- `battery power > 0`: discharging.

## Current modernization direction

The project is moving from a large monolithic Node-RED function toward smaller governor-style modules:

- `Grid Voltage Monitor`: reports voltage constraint state only.
- `Forecast Analysis`: chooses forecast scenario and prepares detailed forecast energy slices.
- `Battery Scheduling`: recommends minimum charge current based on full-by target and detailed interval forecast.
- `Solar Power Governor`: should eventually combine module outputs into actuator decisions.
- `System Workmode Controller`: manages day/night/shortage work mode and export power with readback drift protection.

The older `Smart Export Control` function still exists and should be treated as legacy/reference unless the user explicitly asks to modify it.
