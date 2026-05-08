# Architecture

## Data path

```text
Home Assistant poll-state nodes
  -> Sensor Collector functions
  -> Agregated Sensor Inputs join node
  -> analysis/control modules
  -> Home Assistant service-call nodes / telemetry storage
```

## Collector outputs

- `solcast`: today/tomorrow forecasts, remaining today, forecast power in 30m/1h.
- `pv`: PV production and current PV power.
- `battery`: SOC, capacity, voltage, current, power, max charge current, rolling 1m current/power averages.
- `grid`: grid status, L1 voltage/current/power, voltage min/max/avg, power 1m/5m averages, today import/export energy.
- `load`: L1 load power and 1m/5m averages, today load consumption.
- `sun`: next rising and next setting.
- `inverter`: export surplus power and work mode readback.

## Main Function nodes

See `src/node-red/functions.json` for ids and extracted filenames.

Key functions:

- `forecast-analysis.js`: scenario matching and forecast feature generation.
- `battery-scheduling.js`: detailed-forecast-aware battery charge floor recommendation.
- `grid-voltage-monitor.js`: voltage export pressure state only.
- `solar-power-governor.js`: downstream decision combiner.
- `system-workmode-controller.js`: Export First / Zero Export To Load state machine with drift readback.
- `telemetry-data-storage.js`: NRDB1 compact binary daily logger and descriptor generation.

## Deployment

Import `flows/flows.json` into Node-RED. Do not import extracted function files directly; they are for Git review and controlled re-sync.
