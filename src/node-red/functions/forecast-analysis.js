// Node-RED function node: Forecast Analysis
// Node id: 68ee5efe1e049c24
// Outputs: 2
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/******************************************************************************
 * Forecast Analysis v1.0.2
 * ----------------------------------------------------------------------------
 * Input:
 *   msg.payload = merged site payload
 *
 * Output 1:
 *   msg.topic = "forecast_analysis"
 *   msg.payload = forecast analysis object
 *
 * Output 2:
 *   msg.topic = "battery_scheduling_input"
 *   msg.payload = compact scheduler handoff object
 *
 * Changes in v1.0.2:
 *   - Adds computed remaining detailed forecast in kWh for today
 *   - Places it under legacy today output
 *   - Uses selected forecast scenario
 *   - Removes function_version from payload outputs
 ******************************************************************************/

/*** ---------------- CONFIG ---------------- ***/
const cfg = {
    functionVersion: "1.0.2",
    forecastRefreshMinutes: 10,
    fullBeforeSunsetHours: 2,
    peakThresholdRatio: 0.92,

    plannedDaytimeExportCeilingW: 7500,
    usePlannedDaytimeExportForForecast: true,
    plannedDaytimeExportHeadroomUseRatio: 0.60,

    batteryReserveSocPct: 20.0,
    maxNightDischargeFraction: 0.60,
    tomorrowLoadUseAvgW: true,
    tomorrowPeakWindowExpansionMin: 15,
    tomorrowPeakSurplusUseRatio: 0.85,

    defaultBatteryV: 53.2
};

/*** ---------------- HELPERS ---------------- ***/
function num(v, d = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
}

function round(v, p = 2) {
    const m = Math.pow(10, p);
    return Math.round(num(v, 0) * m) / m;
}

function toMs(v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : 0;
}

function startOfDayMs(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
}

function formatLocalDateTime(ms) {
    if (!ms) return null;
    const d = new Date(ms);
    return d.toLocaleString("sv-SE", {
        hour12: false,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
    }).replace(" ", "T");
}

function getForecastPowerField(scenarioKey) {
    if (scenarioKey === "estimate10") return "pv_estimate10";
    if (scenarioKey === "estimate90") return "pv_estimate90";
    return "pv_estimate";
}

function getForecastEnergyField(scenarioKey) {
    if (scenarioKey === "estimate10") return "estimate10";
    if (scenarioKey === "estimate90") return "estimate90";
    return "estimate";
}

function integrateForecastKWh(arr, field, fromMs, toMsLimit) {
    if (!Array.isArray(arr) || arr.length === 0 || toMsLimit <= fromMs) return 0;

    let total = 0;
    for (let i = 0; i < arr.length; i++) {
        const sMs = toMs(arr[i].period_start);
        if (!sMs) continue;

        const eMs = (i < arr.length - 1)
            ? toMs(arr[i + 1].period_start)
            : (sMs + 30 * 60 * 1000);

        if (eMs <= fromMs || sMs >= toMsLimit) continue;

        const overlapStart = Math.max(fromMs, sMs);
        const overlapEnd = Math.min(toMsLimit, eMs);
        if (overlapEnd <= overlapStart) continue;

        const hours = (overlapEnd - overlapStart) / 3600000;
        total += num(arr[i][field], 0) * hours;
    }

    return total;
}

function buildRemainingDetailedForecastKWh(arr, field, fromMs) {
    if (!Array.isArray(arr) || !arr.length) return [];

    const out = [];

    for (let i = 0; i < arr.length; i++) {
        const sMs = toMs(arr[i].period_start);
        if (!sMs) continue;

        const eMs = (i < arr.length - 1)
            ? toMs(arr[i + 1].period_start)
            : (sMs + 30 * 60 * 1000);

        if (!eMs || eMs <= sMs) continue;
        if (eMs <= fromMs) continue;

        const overlapStart = Math.max(fromMs, sMs);
        const overlapEnd = eMs;
        if (overlapEnd <= overlapStart) continue;

        const durationHours = (overlapEnd - overlapStart) / 3600000;
        const forecastKw = num(arr[i][field], 0);
        const forecastKWh = forecastKw * durationHours;

        out.push({
            period_start: formatLocalDateTime(overlapStart),
            period_end: formatLocalDateTime(overlapEnd),
            duration_min: round(durationHours * 60, 0),
            forecast_kw: round(forecastKw, 3),
            forecast_kwh: round(forecastKWh, 3)
        });
    }

    return out;
}

function chooseScenario(todayForecast, producedTodayKWh, nowMs) {
    const arr = todayForecast?.detailedForecast || [];
    if (!arr.length) {
        return {
            key: "estimate",
            cumulativeForecastKWh: 0,
            errorKWh: 0
        };
    }

    const candidates = ["estimate10", "estimate", "estimate90"].map(key => {
        const powerField = getForecastPowerField(key);
        const cumulative = integrateForecastKWh(arr, powerField, startOfDayMs(nowMs), nowMs);
        return {
            key,
            cumulativeForecastKWh: cumulative,
            errorKWh: Math.abs(producedTodayKWh - cumulative)
        };
    });

    candidates.sort((a, b) => a.errorKWh - b.errorKWh);
    const best = candidates[0];

    return {
        key: best.key,
        cumulativeForecastKWh: round(best.cumulativeForecastKWh, 2),
        errorKWh: round(best.errorKWh, 2)
    };
}

function getPeakWindow(arr, field, ratio) {
    if (!Array.isArray(arr) || !arr.length) {
        return { peakKw: 0, startMs: 0, endMs: 0 };
    }

    let peakKw = 0;
    for (const r of arr) {
        peakKw = Math.max(peakKw, num(r[field], 0));
    }

    if (peakKw <= 0) {
        return { peakKw: 0, startMs: 0, endMs: 0 };
    }

    const threshold = peakKw * ratio;
    let startMsVal = 0;
    let endMsVal = 0;
    let started = false;

    for (let i = 0; i < arr.length; i++) {
        const sMs = toMs(arr[i].period_start);
        if (!sMs) continue;

        const eMs = (i < arr.length - 1)
            ? toMs(arr[i + 1].period_start)
            : (sMs + 30 * 60 * 1000);

        const kw = num(arr[i][field], 0);
        if (kw >= threshold) {
            if (!started) {
                startMsVal = sMs;
                started = true;
            }
            endMsVal = eMs;
        }
    }

    return {
        peakKw: round(peakKw, 2),
        startMs: startMsVal,
        endMs: endMsVal
    };
}

function currentNeededForPowerW(powerW, battV) {
    if (battV <= 0) return 0;
    return powerW / battV;
}

function getCurrentForecastPowerW(arr, field, nowMs) {
    if (!Array.isArray(arr) || !arr.length) return 0;

    for (let i = 0; i < arr.length; i++) {
        const sMs = toMs(arr[i].period_start);
        if (!sMs) continue;

        const eMs = (i < arr.length - 1)
            ? toMs(arr[i + 1].period_start)
            : (sMs + 30 * 60 * 1000);

        if (nowMs >= sMs && nowMs < eMs) {
            return num(arr[i][field], 0) * 1000;
        }
    }

    return 0;
}

function integrateConstantPowerKWh(powerW, fromMs, toMs) {
    if (toMs <= fromMs) return 0;
    const hours = (toMs - fromMs) / 3600000;
    return (powerW * hours) / 1000;
}

function getExpandedWindow(startMs, endMs, expandMin) {
    if (!startMs || !endMs || endMs <= startMs) {
        return { startMs: 0, endMs: 0 };
    }
    const pad = expandMin * 60 * 1000;
    return {
        startMs: startMs - pad,
        endMs: endMs + pad
    };
}

function getTodayAverageLoadW(todayLoadKWh, nowMs, fallbackW) {
    if (!Number.isFinite(todayLoadKWh) || todayLoadKWh < 0) {
        return fallbackW;
    }

    const dayStartMs = startOfDayMs(nowMs);
    const hoursElapsed = Math.max(0.25, (nowMs - dayStartMs) / 3600000);
    const avgLoadW = (todayLoadKWh / hoursElapsed) * 1000;

    if (!Number.isFinite(avgLoadW) || avgLoadW < 0) {
        return fallbackW;
    }

    return avgLoadW;
}

function makeContextKey(version) {
    const safeVersion = String(version || "unknown")
        .replace(/[^0-9A-Za-z._-]/g, "_")
        .replace(/\./g, "_");
    return `forecastAnalysisV${safeVersion}`;
}

/*** ---------------- INPUT EXTRACTION ---------------- ***/
const root = msg.payload || {};
const solcast = root.solcast || {};
const battery = root.battery || {};
const pv = root.pv || {};
const load = root.load || {};
const loadL1 = load.l1 || {};
const sun = root.sun || {};
const inverter = root.inverter || {};

const todayForecast = solcast.solcast_pv_forecast_forecast_today || {};
const tomorrowForecast = solcast.solcast_pv_forecast_forecast_tomorrow || {};
const todayArr = Array.isArray(todayForecast.detailedForecast) ? todayForecast.detailedForecast : [];
const tomorrowArr = Array.isArray(tomorrowForecast.detailedForecast) ? tomorrowForecast.detailedForecast : [];

if (!todayArr.length) {
    node.status({
        fill: "red",
        shape: "ring",
        text: `Forecast Analysis v${cfg.functionVersion}: missing today forecast`
    });
    return [null, null];
}

const now = new Date();
const nowMs = now.getTime();
const dayKey = now.toISOString().slice(0, 10);

const socPct = num(battery.deye_battery, 0);
const batteryCapacityKWh = num(battery.deye_battery_capacity, 0);
const batteryVoltageV = num(battery.deye_battery_voltage, cfg.defaultBatteryV);
const batteryMaxChargeCurrentA = num(battery.deye_battery_max_charging_current, 0);

const todayPvProductionKWh = num(pv.deye_today_production, 0);

const loadPowerW = num(loadL1.power, 0);
const loadPowerAvg1mW = num(loadL1.avg_1m_power, loadPowerW);
const loadPowerAvg5mW = num(loadL1.avg_5m_power, loadPowerAvg1mW);
const todayLoadConsumptionKWh = num(load.deye_today_load_consumption, NaN);

const sunsetMs = toMs(sun.sun_next_setting);
const nextRisingMs = toMs(sun.sun_next_rising);

const exportCeilingW = num(inverter.deye_export_surplus_power, 0);
const solcastRemainingTodayKWh = num(solcast.solcast_pv_forecast_forecast_remaining_today, 0);

/*** ---------------- STATE ---------------- ***/
const CTX_KEY = makeContextKey(cfg.functionVersion);
let state = context.get(CTX_KEY) || {
    initialized: false,
    selectedScenario: "estimate",
    selectedScenarioInfo: null,
    lastScenarioBucket: ""
};

/*** ---------------- FORECAST SCENARIO TRACKING ---------------- ***/
const scenarioBucket = `${dayKey}-${now.getHours()}-${Math.floor(now.getMinutes() / cfg.forecastRefreshMinutes)}`;

if (!state.initialized || state.lastScenarioBucket !== scenarioBucket) {
    const scenarioInfo = chooseScenario(todayForecast, todayPvProductionKWh, nowMs);
    state.selectedScenario = scenarioInfo.key;
    state.selectedScenarioInfo = scenarioInfo;
    state.lastScenarioBucket = scenarioBucket;
}

const activeScenario = state.selectedScenario || "estimate";
const activePowerField = getForecastPowerField(activeScenario);
const activeEnergyField = getForecastEnergyField(activeScenario);
const activeScenarioInfo = state.selectedScenarioInfo || {
    key: activeScenario,
    cumulativeForecastKWh: 0,
    errorKWh: 0
};

/*** ---------------- FORECAST METRICS ---------------- ***/
const remainingTodayForecastKWh = sunsetMs
    ? integrateForecastKWh(todayArr, activePowerField, nowMs, sunsetMs)
    : solcastRemainingTodayKWh;

const fullByMs = sunsetMs ? (sunsetMs - cfg.fullBeforeSunsetHours * 3600000) : 0;

const remainingToFullByForecastKWh = (fullByMs && fullByMs > nowMs)
    ? integrateForecastKWh(todayArr, activePowerField, nowMs, fullByMs)
    : 0;

const peakWindow = getPeakWindow(todayArr, activePowerField, cfg.peakThresholdRatio);
const inPeakWindow = peakWindow.startMs && peakWindow.endMs && nowMs >= peakWindow.startMs && nowMs < peakWindow.endMs;
const peakStillAhead = peakWindow.startMs && nowMs < peakWindow.startMs;
const peakDone = peakWindow.endMs && nowMs >= peakWindow.endMs;

const isDaylightWindow = (() => {
    if (!nextRisingMs || !sunsetMs) return false;
    return Math.floor(sunsetMs / 1000) < Math.floor(nextRisingMs / 1000);
})();

const currentForecastPvW = getCurrentForecastPowerW(todayArr, activePowerField, nowMs);
const forecastSurplusNowW = Math.max(0, currentForecastPvW - loadPowerAvg1mW);
const currentForecastChargeA = currentNeededForPowerW(forecastSurplusNowW, batteryVoltageV);

let remainingPeakWindowKWh = 0;
if (peakStillAhead) {
    remainingPeakWindowKWh = integrateForecastKWh(todayArr, activePowerField, peakWindow.startMs, peakWindow.endMs);
} else if (inPeakWindow) {
    remainingPeakWindowKWh = integrateForecastKWh(todayArr, activePowerField, nowMs, peakWindow.endMs);
} else if (peakDone) {
    remainingPeakWindowKWh = integrateForecastKWh(todayArr, activePowerField, nowMs, sunsetMs);
}

const remainingDetailedForecastKWh = buildRemainingDetailedForecastKWh(todayArr, activePowerField, nowMs);

/*** ---------------- TOMORROW PLANNING ---------------- ***/
const tomorrowEnergyKWh = num(tomorrowForecast[activeEnergyField], 0);
const tomorrowPeakWindowRaw = getPeakWindow(tomorrowArr, activePowerField, cfg.peakThresholdRatio);
const tomorrowPeakKw = tomorrowPeakWindowRaw.peakKw;

const tomorrowPeakWindow = getExpandedWindow(
    tomorrowPeakWindowRaw.startMs,
    tomorrowPeakWindowRaw.endMs,
    cfg.tomorrowPeakWindowExpansionMin
);

let tomorrowPeakWindowForecastKWh = 0;
if (tomorrowPeakWindow.startMs && tomorrowPeakWindow.endMs) {
    tomorrowPeakWindowForecastKWh = integrateForecastKWh(
        tomorrowArr,
        activePowerField,
        tomorrowPeakWindow.startMs,
        tomorrowPeakWindow.endMs
    );
}

const fallbackTomorrowLoadBaseW = cfg.tomorrowLoadUseAvgW ? loadPowerAvg5mW : loadPowerW;
const todayAverageLoadW = getTodayAverageLoadW(todayLoadConsumptionKWh, nowMs, fallbackTomorrowLoadBaseW);
const tomorrowLoadBaseW = todayAverageLoadW;

const tomorrowPeakWindowLoadKWh = integrateConstantPowerKWh(
    tomorrowLoadBaseW,
    tomorrowPeakWindow.startMs,
    tomorrowPeakWindow.endMs
);

const tomorrowPeakWindowHours = (
    tomorrowPeakWindow.startMs &&
    tomorrowPeakWindow.endMs &&
    tomorrowPeakWindow.endMs > tomorrowPeakWindow.startMs
)
    ? (tomorrowPeakWindow.endMs - tomorrowPeakWindow.startMs) / 3600000
    : 0;

const forecastPlanningExportCeilingW =
    cfg.usePlannedDaytimeExportForForecast
        ? cfg.plannedDaytimeExportCeilingW
        : exportCeilingW;

const forecastPlanningExportHeadroomRatio =
    cfg.usePlannedDaytimeExportForForecast
        ? cfg.plannedDaytimeExportHeadroomUseRatio
        : 0.92;

const safeExportTargetW = forecastPlanningExportCeilingW > 0
    ? forecastPlanningExportCeilingW * forecastPlanningExportHeadroomRatio
    : 0;

const tomorrowPeakWindowExportKWhRaw = (safeExportTargetW > 0 && tomorrowPeakWindowHours > 0)
    ? (safeExportTargetW * tomorrowPeakWindowHours) / 1000
    : 0;

const tomorrowPeakWindowExportKWh = Math.min(
    tomorrowPeakWindowForecastKWh,
    tomorrowPeakWindowExportKWhRaw
);

const tomorrowPeakTroublesomeSurplusKWh = Math.max(
    0,
    tomorrowPeakWindowForecastKWh - tomorrowPeakWindowLoadKWh - tomorrowPeakWindowExportKWh
);

const storedEnergyKWh = Math.max(0, Math.min((socPct / 100) * batteryCapacityKWh, batteryCapacityKWh));
const reserveEnergyKWh = batteryCapacityKWh * (cfg.batteryReserveSocPct / 100);
const availableNightDischargeKWh = Math.max(0, storedEnergyKWh - reserveEnergyKWh);

const maxNightDischargeKWh = Math.min(
    availableNightDischargeKWh,
    batteryCapacityKWh * cfg.maxNightDischargeFraction
);

const recommendedNightDischargeKWhForecast = Math.max(
    0,
    Math.min(
        tomorrowPeakTroublesomeSurplusKWh * cfg.tomorrowPeakSurplusUseRatio,
        maxNightDischargeKWh
    )
);

const tomorrowPotentialExcessKWh = tomorrowPeakTroublesomeSurplusKWh;

/*** ---------------- OUTPUT OBJECTS ---------------- ***/
const forecastAnalysis = {
    context_key: CTX_KEY,

    timestamps: {
        sunset: sunsetMs ? formatLocalDateTime(sunsetMs) : null,
        next_rising: nextRisingMs ? formatLocalDateTime(nextRisingMs) : null,
        full_by: fullByMs ? formatLocalDateTime(fullByMs) : null
    },

    flags: {
        is_daylight_window: isDaylightWindow,
        in_peak_window: !!inPeakWindow,
        peak_still_ahead: !!peakStillAhead,
        peak_done: !!peakDone
    },

    scenario: {
        selected_scenario: activeScenario,
        matched_cumulative_forecast_kwh: round(activeScenarioInfo.cumulativeForecastKWh, 2),
        scenario_error_kwh: round(activeScenarioInfo.errorKWh, 2)
    },

    today: {
        produced_today_kwh: round(todayPvProductionKWh, 2),
        remaining_today_forecast_kwh: round(remainingTodayForecastKWh, 2),
        remaining_to_fullby_forecast_kwh: round(remainingToFullByForecastKWh, 2),
        current_forecast_pv_w: round(currentForecastPvW, 0),
        current_forecast_charge_a: round(currentForecastChargeA, 2),
        forecast_surplus_now_w: round(forecastSurplusNowW, 0),
        remaining_peak_window_kwh: round(remainingPeakWindowKWh, 2),
        solcast_remaining_today_kwh_sensor: round(solcastRemainingTodayKWh, 2),
        detailed_forecast_kwh: remainingDetailedForecastKWh
    },

    peak_window: {
        peak_kw: round(peakWindow.peakKw, 2),
        start: peakWindow.startMs ? formatLocalDateTime(peakWindow.startMs) : null,
        end: peakWindow.endMs ? formatLocalDateTime(peakWindow.endMs) : null
    },

    tomorrow: {
        tomorrow_energy_kwh: round(tomorrowEnergyKWh, 2),
        tomorrow_peak_kw: round(tomorrowPeakKw, 2),
        tomorrow_peak_window_start: tomorrowPeakWindow.startMs ? formatLocalDateTime(tomorrowPeakWindow.startMs) : null,
        tomorrow_peak_window_end: tomorrowPeakWindow.endMs ? formatLocalDateTime(tomorrowPeakWindow.endMs) : null,
        today_load_consumption_kwh: Number.isFinite(todayLoadConsumptionKWh) ? round(todayLoadConsumptionKWh, 2) : null,
        tomorrow_load_base_w: round(tomorrowLoadBaseW, 0),
        tomorrow_peak_window_forecast_kwh: round(tomorrowPeakWindowForecastKWh, 2),
        tomorrow_peak_window_load_kwh: round(tomorrowPeakWindowLoadKWh, 2),
        tomorrow_peak_window_export_kwh: round(tomorrowPeakWindowExportKWh, 2),
        tomorrow_peak_troublesome_surplus_kwh: round(tomorrowPeakTroublesomeSurplusKWh, 2),
        available_night_discharge_kwh: round(availableNightDischargeKWh, 2),
        max_night_discharge_kwh: round(maxNightDischargeKWh, 2),
        recommended_night_discharge_kwh_from_forecast: round(recommendedNightDischargeKWhForecast, 2),
        tomorrow_potential_excess_kwh: round(tomorrowPotentialExcessKWh, 2)
    }
};

const batterySchedulingInput = {
    timestamps: {
        full_by: fullByMs ? formatLocalDateTime(fullByMs) : null
    },

    flags: {
        is_daylight_window: isDaylightWindow,
        in_peak_window: !!inPeakWindow,
        peak_still_ahead: !!peakStillAhead,
        peak_done: !!peakDone
    },

    scenario: {
        selected_scenario: activeScenario
    },

    today: {
        remaining_today_forecast_kwh: round(remainingTodayForecastKWh, 2),
        remaining_to_fullby_forecast_kwh: round(remainingToFullByForecastKWh, 2),
        current_forecast_charge_a: round(currentForecastChargeA, 2),
        forecast_surplus_now_w: round(forecastSurplusNowW, 0),
        remaining_peak_window_kwh: round(remainingPeakWindowKWh, 2),
        detailed_forecast_kwh: remainingDetailedForecastKWh
    },

    battery: {
        battery_soc_pct: round(socPct, 2),
        battery_capacity_kwh: round(batteryCapacityKWh, 2),
        battery_voltage_v: round(batteryVoltageV, 2),
        current_configured_max_charge_current_a: round(batteryMaxChargeCurrentA, 0)
    }
};

state.initialized = true;
context.set(CTX_KEY, state);

node.status({
    fill: "blue",
    shape: "ring",
    text: `Forecast Analysis | fc:${activeScenario} | peak:${round(peakWindow.peakKw, 1)}kW | rem:${round(remainingTodayForecastKWh, 1)}kWh`
});

const msgForecast = {
    ...msg,
    topic: "forecast_analysis",
    payload: forecastAnalysis
};

const msgBatteryInput = {
    ...msg,
    topic: "battery_scheduling_input",
    payload: batterySchedulingInput
};

return [msgForecast, msgBatteryInput];