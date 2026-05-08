# Refactor backlog

## Near term

1. Confirm `Solar Power Governor` is the active control path and decide whether `Smart Export Control` should remain only as legacy reference.
2. Add deterministic fixture tests for:
   - high voltage pressure at/above 253 V,
   - constrained voltage band,
   - daylight full-by scheduling,
   - detailed forecast slot shaping,
   - solar shortage latch in `System Workmode Controller`.
3. Add a small Node-RED function runtime harness for pure helper-level tests.
4. Keep `Battery Scheduling` v2.1.0 behavior: use `today.detailed_forecast_kwh` to shape minimum charge current by interval forecast, not by flat average.
5. Document expected `Solar Power Governor` input/output contract after the next real-world run.

## Safety checks before live deploy

- Confirm Home Assistant service-call nodes still target the intended entities.
- Confirm no duplicate actuator paths fight each other.
- Confirm debug-only functions do not send actuator payloads.
- Confirm telemetry file path `/homeassistant/www/nrdb` is valid in the Home Assistant container.
