# Home Assistant entities used by the flow

## Solcast

- `sensor.solcast_pv_forecast_forecast_today`
- `sensor.solcast_pv_forecast_forecast_tomorrow`
- `sensor.solcast_pv_forecast_forecast_remaining_today`
- `sensor.solcast_pv_forecast_power_in_30_minutes`
- `sensor.solcast_pv_forecast_power_in_1_hour`

## Battery

- `sensor.deye_battery`
- `sensor.deye_battery_capacity`
- `sensor.deye_battery_voltage`
- `sensor.deye_battery_current`
- `sensor.deye_battery_power`
- `sensor.deye_today_battery_charge`
- `number.deye_battery_max_charging_current`

## PV

- `sensor.deye_today_production`
- `sensor.deye_pv_power`

## Grid

- `binary_sensor.deye_grid`
- `sensor.deye_grid_l1_voltage`
- `sensor.deye_grid_l1_current`
- `sensor.deye_grid_l1_power`
- `sensor.deye_today_energy_export`
- `sensor.deye_today_energy_import`

## Load

- `sensor.deye_load_l1_power`
- `sensor.deye_today_load_consumption`

## Sun

- `sensor.sun_next_rising`
- `sensor.sun_next_setting`

## Inverter controls/readback

- `number.deye_export_surplus_power`
- `select.deye_work_mode`
- `number.deye_battery_max_charging_current`
