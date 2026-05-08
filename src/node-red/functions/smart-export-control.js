// Node-RED function node: Smart Export Control
// Node id: 6fb051f20c28cdfb
// Outputs: 2
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/******************************************************************************
 * Smart Export Control v2.4.9
 * ----------------------------------------------------------------------------
 * Priority order:
 *  1) Voltage protection
 *  2) Battery headroom reservation
 *  3) Battery schedule
 *  4) Export optimization
 *  5) Forecast planning
 *  6) Waste tracking
 *
 * OUTPUT 1:
 *   msg.payload = target max battery charge current in A
 *
 * OUTPUT 2:
 *   full debug object
 *
 * SIGN CONVENTIONS
 *   grid.l1.power: negative = export, positive = import
 *   battery current: negative = charging, positive = discharging
 *   battery power:   negative = charging, positive = discharging
 ******************************************************************************/

/*** ---------------- CONFIG ---------------- ***/
const cfg = {

    functionVersion: "2.4.9",
    debugMode: "FULL",   // OFF | INFO | NORMAL | VERBOSE | FULL

    // inverter / battery limits
    minChargeA: 0,
    maxChargeA: 185,
    stepA: 10,

    // voltage protection
    highAvgV: 253.0,
    lowAvgV: 251.0,
    stepHoldMs: 20 * 1000,

    // battery schedule
    batteryFullSocPct: 100.0,
    batteryNearFullSocPct: 99,
    fullBeforeSunsetHours: 2,
    fullBySafetyFactor: 1.05,

    // forecast tracking
    forecastRefreshMinutes: 10,

    // forecast planning export model
    plannedDaytimeExportCeilingW: 7500,
    usePlannedDaytimeExportForForecast: true,
    plannedDaytimeExportHeadroomUseRatio: 0.60,

    // peak detection
    peakThresholdRatio: 0.92,

    // export optimization
    exportHeadroomUseRatio: 0.92,
    exportStrongMarginW: 350,
    importStrongMarginW: 250,
    optimizationRampA: 10,

    // schedule shaping
    schedulePeakBoostA: 10,
    scheduleLoadUseAvg: true,

    // headroom reservation
    reservePeakEnergyRatio: 0.30,      // reserve this fraction of remaining peak-window energy
    reservePeakEnergyCapKWh: 4.0,      // absolute cap on reserved battery room
    reservePeakEnergyFloorKWh: 1.0,    // minimum useful reserve if peak still ahead
    reserveDisabledSocPct: 96.0,       // above this, reserve logic is mostly moot
    postPeakReleaseRatio: 0.25,        // after peak window only keep small residual reserve

    // waste tracking
    curtailTrackSocPct: 98.0,
    curtailTrackMinPvW: 800,
    curtailTrackExportNearLimitRatio: 0.90,

    // tomorrow planning
    tomorrowRoomPrepRatio: 0.70,
    overnightReserveKWh: 1.0,

    // v2.3 night discharge recommendation
    batteryReserveSocPct: 20.0,            // do not recommend discharging below this SoC overnight
    maxNightDischargeFraction: 0.60,       // max recommended night discharge as fraction of battery capacity
    tomorrowLoadUseAvgW: true,             // use avg load as baseline for tomorrow peak estimate
    tomorrowPeakWindowExpansionMin: 15,    // widen tomorrow peak window on both sides
    tomorrowPeakSurplusUseRatio: 0.85,      // safety factor for recommendation

    // electrical assumptions
    defaultBatteryV: 53.2,

    // status
    statusMaxLen: 140
};

/*** ---------------- HELPERS ---------------- ***/
function buildDebugPayload(mode, full) {

    if (mode === "OFF") {
        return null;
    }

    const base = full.smart_export_control;

    if (mode === "INFO") {
        return {
            smart_export_control: {
                priority: base.priority,
                reason: base.reason,
                target_max_charge_current_a: base.target_max_charge_current_a,
                current_configured_max_charge_current_a: base.current_configured_max_charge_current_a,
                is_daylight_window: base.is_daylight_window,
                peak_window: base.peak_window,
                forecast_planning: {
                    recommended_night_discharge_kwh:
                        base.waste_tracking.recommended_night_discharge_kwh,
                    reason:
                        base.waste_tracking.recommended_night_discharge_reason
                },
                timestamps: base.timestamps
            }
        };
    }

    if (mode === "NORMAL") {
        return {
            smart_export_control: {
                priority: base.priority,
                reason: base.reason,
                is_daylight_window: base.is_daylight_window,

                forecast: base.forecast,
                battery_schedule: base.battery_schedule,
                headroom_reservation: base.headroom_reservation,
                peak_window: base.peak_window,
                forecast_planning: base.forecast_planning,
                waste_tracking: base.waste_tracking,
                timestamps: base.timestamps
            }
        };
    }

    if (mode === "VERBOSE") {
        return {
            smart_export_control: {
                ...base,
                site_power: base.site_power,
                export_optimization: base.export_optimization,
                voltage_protection: base.voltage_protection
            }
        };
    }

    if (mode === "FULL") {
        return full;
    }

    return full;
}

function num(v, d = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
}

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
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

function formatClock(ms) {
    if (!ms) return "--:--";
    const d = new Date(ms);
    return d.toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
    });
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
        const kw = num(arr[i][field], 0);
        total += kw * hours;
    }
    return total;
}

function chooseScenario(todayForecast, producedTodayKWh, nowMs) {
    const arr = todayForecast?.detailedForecast || [];
    if (!arr.length) {
        return {
            key: "estimate",
            powerField: "pv_estimate",
            energyField: "estimate",
            cumulativeForecastKWh: 0,
            errorKWh: 0,
            candidates: []
        };
    }

    const candidates = ["estimate10", "estimate", "estimate90"].map(key => {
        const powerField = getForecastPowerField(key);
        const energyField = getForecastEnergyField(key);
        const cumulative = integrateForecastKWh(arr, powerField, startOfDayMs(nowMs), nowMs);
        return {
            key,
            powerField,
            energyField,
            cumulativeForecastKWh: cumulative,
            errorKWh: Math.abs(producedTodayKWh - cumulative)
        };
    });

    candidates.sort((a, b) => a.errorKWh - b.errorKWh);
    const best = candidates[0];

    return {
        key: best.key,
        powerField: best.powerField,
        energyField: best.energyField,
        cumulativeForecastKWh: round(best.cumulativeForecastKWh, 2),
        errorKWh: round(best.errorKWh, 2),
        candidates: candidates.map(c => ({
            key: c.key,
            cumulativeForecastKWh: round(c.cumulativeForecastKWh, 2),
            errorKWh: round(c.errorKWh, 2)
        }))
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

function currentNeededForEnergyByDeadline(energyKWh, hoursLeft, battV) {
    if (energyKWh <= 0 || hoursLeft <= 0 || battV <= 0) return 0;
    const avgPowerW = (energyKWh * 1000) / hoursLeft;
    return avgPowerW / battV;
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

function roundToStepA(valueA, stepA, mode) {
    if (mode === "down") return Math.floor(valueA / stepA) * stepA;
    if (mode === "up") return Math.ceil(valueA / stepA) * stepA;
    return Math.round(valueA / stepA) * stepA;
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

function stableStringify(obj) {
    if (obj === null || typeof obj !== "object") {
        return JSON.stringify(obj);
    }

    if (Array.isArray(obj)) {
        return "[" + obj.map(stableStringify).join(",") + "]";
    }

    const keys = Object.keys(obj).sort();
    return "{" + keys.map(k => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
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
    return `smartExportControlV${safeVersion}`;
}

/*** ---------------- INPUT EXTRACTION ---------------- ***/
const root = msg.payload || {};
const solcast = root.solcast || {};
const battery = root.battery || {};
const pv = root.pv || {};
const grid = root.grid || {};
const gridL1 = grid.l1 || {};
const load = root.load || {};
const loadL1 = load.l1 || {};
const sun = root.sun || {};
const inverter = root.inverter || {};

const todayForecast = solcast.solcast_pv_forecast_forecast_today || {};
const tomorrowForecast = solcast.solcast_pv_forecast_forecast_tomorrow || {};
const todayArr = Array.isArray(todayForecast.detailedForecast) ? todayForecast.detailedForecast : [];
const tomorrowArr = Array.isArray(tomorrowForecast.detailedForecast) ? tomorrowForecast.detailedForecast : [];

if (!todayArr.length) {
    node.status({ fill: "red", shape: "ring", text: `SEC v${cfg.functionVersion}: missing today forecast` });
    return [null, null];
}

const now = new Date();
const nowMs = now.getTime();
const dayKey = now.toISOString().slice(0, 10);

const socPct = num(battery.deye_battery, 0);
const batteryCapacityKWh = num(battery.deye_battery_capacity, 0);
const batteryCurrentA = num(battery.deye_battery_current, 0);
const batteryCurrentAvg1mA = num(battery.deye_battery_current_avg_1m, batteryCurrentA);
const batteryMaxChargeCurrentA = num(battery.deye_battery_max_charging_current, 0);
const batteryPowerW = num(battery.deye_battery_power, 0);
const batteryPowerAvg1mW = num(battery.deye_battery_power_avg_1m, batteryPowerW);
const batteryVoltageV = num(battery.deye_battery_voltage, cfg.defaultBatteryV);
const todayBatteryChargeKWh = num(battery.deye_today_battery_charge, 0);

const pvPowerW = num(pv.deye_pv_power, 0);
const todayPvProductionKWh = num(pv.deye_today_production, 0);

const gridStatus = String(grid.status || "unknown");
const gridTodayExportKWh = num(grid.today_energy_export, 0);
const gridTodayImportKWh = num(grid.today_energy_import, 0);
const gridPowerW = num(gridL1.power, 0);
const gridPowerAvg1mW = num(gridL1.power_avg_1m, gridPowerW);
const gridPowerAvg5mW = num(gridL1.power_avg_5m, gridPowerAvg1mW);
const gridVoltageAvg = num(gridL1.voltage_avg, 0);
const gridVoltageMin = num(gridL1.voltage_min, 0);
const gridVoltageMax = num(gridL1.voltage_max, 0);

const loadPowerW = num(loadL1.power, 0);
const loadPowerAvg1mW = num(loadL1.avg_1m_power, loadPowerW);
const loadPowerAvg5mW = num(loadL1.avg_5m_power, loadPowerAvg1mW);
const todayLoadConsumptionKWh = num(load.deye_today_load_consumption, NaN);

const sunsetMs = toMs(sun.sun_next_setting);
const nextRisingMs = toMs(sun.sun_next_rising);

const exportCeilingW = num(inverter.deye_export_surplus_power, 0);
const workMode = String(inverter.deye_work_mode || "");

const solcastRemainingTodayKWh = num(solcast.solcast_pv_forecast_forecast_remaining_today, 0);
const solcastPowerIn30mW = num(solcast.solcast_pv_forecast_power_in_30_minutes, 0);
const solcastPowerIn1hW = num(solcast.solcast_pv_forecast_power_in_1_hour, 0);

const isDaylightWindow = (() => {
        if (!nextRisingMs || !sunsetMs) return false;
            return Math.floor(sunsetMs / 1000) < Math.floor(nextRisingMs / 1000);
            })();
/*** ---------------- STATE ---------------- ***/
const CTX_KEY = makeContextKey(cfg.functionVersion);
let state = context.get(CTX_KEY) || {
    initialized: false,
    selectedScenario: "estimate",
    selectedScenarioInfo: null,
    lastScenarioBucket: "",
    targetChargeA: batteryMaxChargeCurrentA,
    lastSentTargetChargeA: null,
    lastStepChangeMs: 0,
    estimatedCurtailedTodayKWh: 0,
    lastSampleMs: nowMs,
    lastResetDayKey: "",
    lastDebugSignature: null,
    voltageProtectionActive: false
};

if (state.lastResetDayKey !== dayKey) {
    state.estimatedCurtailedTodayKWh = 0;
    state.lastResetDayKey = dayKey;
}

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
    errorKWh: 0,
    candidates: []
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

const currentForecastPvW = getCurrentForecastPowerW(todayArr, activePowerField, nowMs);

/*** ---------------- BATTERY / SCHEDULE METRICS ---------------- ***/
const storedEnergyKWh = clamp((socPct / 100) * batteryCapacityKWh, 0, batteryCapacityKWh);
const freeBatteryRoomKWh = clamp(batteryCapacityKWh - storedEnergyKWh, 0, batteryCapacityKWh);
const energyToFullKWh = clamp(((cfg.batteryFullSocPct - socPct) / 100) * batteryCapacityKWh, 0, batteryCapacityKWh);

let hoursToFullBy = 0;
if (fullByMs && fullByMs > nowMs) {
    hoursToFullBy = (fullByMs - nowMs) / 3600000;
}

let requiredScheduleChargeA = 0;
if (hoursToFullBy > 0 && energyToFullKWh > 0) {
    requiredScheduleChargeA = currentNeededForEnergyByDeadline(
        energyToFullKWh * cfg.fullBySafetyFactor,
        hoursToFullBy,
        batteryVoltageV
    );
}
requiredScheduleChargeA = roundToStepA(requiredScheduleChargeA, cfg.stepA, "up");
requiredScheduleChargeA = clamp(requiredScheduleChargeA, cfg.minChargeA, cfg.maxChargeA);

const canLikelyFillBeforeDeadline = remainingToFullByForecastKWh >= (energyToFullKWh * 0.90);
const exportOptimizationAllowed = remainingTodayForecastKWh >= energyToFullKWh;

// forecast-slot-aware available charging current
const scheduleLoadBaseW = cfg.scheduleLoadUseAvg ? loadPowerAvg1mW : loadPowerW;
const forecastSurplusNowW = Math.max(0, currentForecastPvW - scheduleLoadBaseW);
let currentForecastChargeA = currentNeededForPowerW(forecastSurplusNowW, batteryVoltageV);
currentForecastChargeA = roundToStepA(currentForecastChargeA, cfg.stepA, "down");
currentForecastChargeA = clamp(currentForecastChargeA, cfg.minChargeA, cfg.maxChargeA);

/*** ---------------- HEADROOM RESERVATION ---------------- ***/
// Estimate how much battery room should be preserved for the forecast peak/export window
let remainingPeakWindowKWh = 0;
if (peakStillAhead) {
    remainingPeakWindowKWh = integrateForecastKWh(todayArr, activePowerField, peakWindow.startMs, peakWindow.endMs);
} else if (inPeakWindow) {
    remainingPeakWindowKWh = integrateForecastKWh(todayArr, activePowerField, nowMs, peakWindow.endMs);
} else if (peakDone) {
    remainingPeakWindowKWh = integrateForecastKWh(todayArr, activePowerField, nowMs, sunsetMs);
}

let desiredReserveKWh = 0;
if (socPct < cfg.reserveDisabledSocPct && peakWindow.startMs && peakWindow.endMs) {
    if (peakStillAhead || inPeakWindow) {
        desiredReserveKWh = clamp(
            remainingPeakWindowKWh * cfg.reservePeakEnergyRatio,
            cfg.reservePeakEnergyFloorKWh,
            cfg.reservePeakEnergyCapKWh
        );
    } else if (peakDone) {
        desiredReserveKWh = clamp(
            remainingPeakWindowKWh * cfg.postPeakReleaseRatio,
            0,
            cfg.reservePeakEnergyCapKWh
        );
    }
}

// never reserve more than current free room or more than battery capacity
desiredReserveKWh = clamp(desiredReserveKWh, 0, batteryCapacityKWh);

// how much additional room still must be preserved from this moment onward
const reserveGapKWh = Math.max(0, desiredReserveKWh - freeBatteryRoomKWh);

// Convert desired reserve into a "max allowed charge current now"
// if reserveGapKWh > 0, battery is already too full relative to desired reserve -> suppress charging
let maxAllowedByHeadroomA = cfg.maxChargeA;
if (reserveGapKWh > 0.01) {
    maxAllowedByHeadroomA = 0;
} else {
    // If free room already >= desired reserve, allow only the part above reserve to be used.
    const usableRoomAboveReserveKWh = Math.max(0, freeBatteryRoomKWh - desiredReserveKWh);

    if (fullByMs && fullByMs > nowMs) {
        const hoursLeft = Math.max(0.25, (fullByMs - nowMs) / 3600000);
        maxAllowedByHeadroomA = currentNeededForEnergyByDeadline(
            usableRoomAboveReserveKWh,
            hoursLeft,
            batteryVoltageV
        );
    } else {
        maxAllowedByHeadroomA = currentNeededForPowerW(currentForecastPvW, batteryVoltageV);
    }
}
maxAllowedByHeadroomA = roundToStepA(maxAllowedByHeadroomA, cfg.stepA, "down");
maxAllowedByHeadroomA = clamp(maxAllowedByHeadroomA, cfg.minChargeA, cfg.maxChargeA);

/*** ---------------- EXPORT OPTIMIZATION METRICS ---------------- ***/
// negative grid power = export
const exportNowW = Math.max(0, -gridPowerW);
const exportAvg1mW = Math.max(0, -gridPowerAvg1mW);
const exportAvg5mW = Math.max(0, -gridPowerAvg5mW);
const importAvg1mW = Math.max(0, gridPowerAvg1mW);

const usableExportTargetW = exportCeilingW > 0
    ? Math.max(0, exportCeilingW * cfg.exportHeadroomUseRatio)
    : 0;

const exportPressureHigh = exportCeilingW > 0 && exportAvg1mW >= (usableExportTargetW - cfg.exportStrongMarginW);
const importPressureHigh = gridPowerAvg1mW >= cfg.importStrongMarginW;

/*** ---------------- TOMORROW PLANNING v2.3 ---------------- ***/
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

// use today's accumulated load energy as the primary tomorrow daytime proxy;
// fall back to current power averages if the energy sensor is unavailable
const fallbackTomorrowLoadBaseW = cfg.tomorrowLoadUseAvgW ? loadPowerAvg5mW : loadPowerW;

const todayAverageLoadW = getTodayAverageLoadW(
    todayLoadConsumptionKWh,
    nowMs,
    fallbackTomorrowLoadBaseW
);

const tomorrowLoadBaseW = todayAverageLoadW;

const tomorrowPeakWindowLoadKWh = integrateConstantPowerKWh(
    tomorrowLoadBaseW,
    tomorrowPeakWindow.startMs,
    tomorrowPeakWindow.endMs
);

// safe export during tomorrow peak window
const tomorrowPeakWindowHours = (
    tomorrowPeakWindow.startMs && tomorrowPeakWindow.endMs && tomorrowPeakWindow.endMs > tomorrowPeakWindow.startMs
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
        : cfg.exportHeadroomUseRatio;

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

// troublesome surplus is only the part of tomorrow's peak window energy
// that cannot be consumed by expected load and cannot be safely exported
const tomorrowPeakTroublesomeSurplusKWh = Math.max(
    0,
    tomorrowPeakWindowForecastKWh - tomorrowPeakWindowLoadKWh - tomorrowPeakWindowExportKWh
);

// available battery energy above reserve SoC
const reserveEnergyKWh = batteryCapacityKWh * (cfg.batteryReserveSocPct / 100);
const availableNightDischargeKWh = Math.max(0, storedEnergyKWh - reserveEnergyKWh);

// hard upper bound for recommendation
const maxNightDischargeKWh = Math.min(
    availableNightDischargeKWh,
    batteryCapacityKWh * cfg.maxNightDischargeFraction
);

// final recommendation
const recommendedNightDischargeKWhForecast = clamp(
    tomorrowPeakTroublesomeSurplusKWh * cfg.tomorrowPeakSurplusUseRatio,
    0,
    maxNightDischargeKWh
);

// keep this debug field name for consistency with the rest of the function
const tomorrowPotentialExcessKWh = tomorrowPeakTroublesomeSurplusKWh;

/*** ---------------- WASTE TRACKING ---------------- ***/
const dtHours = Math.max(0, (nowMs - (state.lastSampleMs || nowMs)) / 3600000);
state.lastSampleMs = nowMs;

if (dtHours > 0) {
    const likelyCurtail = (
        socPct >= cfg.curtailTrackSocPct &&
        pvPowerW >= cfg.curtailTrackMinPvW &&
        (
            (exportCeilingW > 0 && exportAvg1mW >= exportCeilingW * cfg.curtailTrackExportNearLimitRatio) ||
            (socPct >= cfg.batteryNearFullSocPct && Math.abs(batteryPowerAvg1mW) < 300)
        )
    );

    if (likelyCurtail) {
        const batteryChargeAbsorbW = Math.max(0, -batteryPowerAvg1mW);
        const exportAllowanceLeftW = exportCeilingW > 0 ? Math.max(0, exportCeilingW - exportAvg1mW) : 0;
        const approxExcessW = Math.max(0, pvPowerW - loadPowerAvg1mW - batteryChargeAbsorbW - exportAllowanceLeftW);
        state.estimatedCurtailedTodayKWh += (approxExcessW * dtHours) / 1000;
    }
}

/*** ---------------- DECISION ENGINE ---------------- ***/
let targetChargeA = clamp(
    roundToStepA((state.targetChargeA || batteryMaxChargeCurrentA), cfg.stepA, "nearest"),
    cfg.minChargeA,
    cfg.maxChargeA
);

let priority = "hold";
let reason = "hold";
let changedByStep = false;
let scheduleFloorA = 0;
let scheduleCapA = cfg.maxChargeA;

const canStepNow = (nowMs - (state.lastStepChangeMs || 0)) >= cfg.stepHoldMs;

// arm latch when voltage is high
if (gridStatus === "on" && gridVoltageAvg >= cfg.highAvgV) {
    state.voltageProtectionActive = true;
}

// 1) VOLTAGE PROTECTION (latched)
if (gridStatus === "on" && state.voltageProtectionActive) {
    priority = "voltage_protection";

    if (gridVoltageAvg >= cfg.highAvgV) {
        reason = `Vavg ${round(gridVoltageAvg, 1)} >= ${cfg.highAvgV}`;

        if (canStepNow) {
            targetChargeA = clamp(targetChargeA + cfg.stepA, cfg.minChargeA, cfg.maxChargeA);
            state.lastStepChangeMs = nowMs;
            changedByStep = true;
        }
    }
    else if (gridVoltageAvg < cfg.lowAvgV) {
        reason = `Vavg ${round(gridVoltageAvg, 1)} < ${cfg.lowAvgV}`;

        if (canStepNow) {
            targetChargeA = clamp(targetChargeA - cfg.stepA, cfg.minChargeA, cfg.maxChargeA);
            state.lastStepChangeMs = nowMs;
            changedByStep = true;
        }

        // release only when fully relaxed
        if (targetChargeA <= cfg.minChargeA) {
            state.voltageProtectionActive = false;
        }
    }
    else {
        reason = `hold band ${cfg.lowAvgV}-${cfg.highAvgV}V`;
        // do nothing: keep current targetChargeA unchanged
    }
}

// 2) BATTERY HEADROOM RESERVATION + 3) BATTERY SCHEDULE
else if (isDaylightWindow && fullByMs && nowMs < fullByMs) {
    priority = "battery_schedule";

    // Minimum schedule floor
    if (energyToFullKWh > 0.01 && canLikelyFillBeforeDeadline) {
        if (currentForecastChargeA >= requiredScheduleChargeA) {
            scheduleFloorA = requiredScheduleChargeA;
            reason = `full by ${formatClock(fullByMs)} | floor ${requiredScheduleChargeA}A`;
        } else {
            scheduleFloorA = currentForecastChargeA;
            reason = `full by ${formatClock(fullByMs)} | avail ${currentForecastChargeA}A`;
        }

        if (inPeakWindow && socPct < cfg.batteryNearFullSocPct) {
            scheduleFloorA = clamp(
                Math.max(scheduleFloorA, Math.min(requiredScheduleChargeA + cfg.schedulePeakBoostA, currentForecastChargeA + cfg.schedulePeakBoostA)),
                cfg.minChargeA,
                cfg.maxChargeA
            );
            reason += " | peak boost";
        }
    } else {
        scheduleFloorA = 0;
        reason = `headroom reserve`;
    }

    // Maximum schedule cap from reserve logic
    scheduleCapA = maxAllowedByHeadroomA;

    // If peak is still ahead and reserve says "don't fill more", that takes precedence.
    // But if we are mathematically at risk of missing full-by deadline, allow schedule to override reserve.
    const scheduleUrgent = (
        energyToFullKWh > 0.01 &&
        hoursToFullBy > 0 &&
        !canLikelyFillBeforeDeadline
    );

    if (scheduleUrgent) {
        priority = "battery_schedule_urgent";
        reason = `deadline risk | floor ${requiredScheduleChargeA}A`;
        scheduleCapA = cfg.maxChargeA;
        scheduleFloorA = Math.max(scheduleFloorA, requiredScheduleChargeA);
    } else if (desiredReserveKWh > 0 && !inPeakWindow && !peakDone) {
        priority = "headroom_reservation";
        reason = `reserve ${round(desiredReserveKWh, 2)}kWh | cap ${scheduleCapA}A`;
    }

    // Apply band [scheduleFloorA, scheduleCapA]
    if (scheduleCapA < scheduleFloorA) {
        // If reserve cap conflicts with floor, floor wins only enough to stay on schedule.
        targetChargeA = scheduleFloorA;
    } else {
        targetChargeA = clamp(targetChargeA, scheduleFloorA, scheduleCapA);
    }

    // Active de-rate path: if current setting is above allowed cap, step down during day
    if (targetChargeA > scheduleCapA) {
        targetChargeA = scheduleCapA;
    }

    if (batteryMaxChargeCurrentA > scheduleCapA && canStepNow) {
        targetChargeA = Math.max(cfg.minChargeA, scheduleCapA);
        state.lastStepChangeMs = nowMs;
        changedByStep = true;
    }
}

// 4) EXPORT OPTIMIZATION
else if (
    isDaylightWindow &&
    exportCeilingW > 0 &&
    !exportOptimizationAllowed &&
    energyToFullKWh > 0.01
) {
    priority = "battery_schedule_priority_lock";
    reason = `export optimization blocked: remaining forecast ${round(remainingTodayForecastKWh, 2)}kWh below battery need ${round(energyToFullKWh, 2)}kWh`;

    // Keep battery-focused control. Do not let export optimization take over.
    // If Export First is active, fully open battery charge ceiling.
    if (workMode === "Export First" && freeBatteryRoomKWh > 0.10) {
        targetChargeA = cfg.maxChargeA;
        reason += " | export-first max-open";
    } else if (currentForecastChargeA > 0) {
        targetChargeA = clamp(currentForecastChargeA, cfg.minChargeA, cfg.maxChargeA);
    } else {
        targetChargeA = Math.max(targetChargeA, 0);
    }
}

// 5) FORECAST PLANNING
if (
    priority === "hold" &&
    isDaylightWindow &&
    tomorrowPotentialExcessKWh > 0.5 &&
    socPct >= cfg.batteryNearFullSocPct &&
    inPeakWindow
) {
    priority = "forecast_planning";
    reason = `prepare room tomorrow ${round(recommendedNightDischargeKWhForecast, 1)}kWh`;
}

// import relief
if (
    priority === "hold" &&
    isDaylightWindow &&
    importPressureHigh &&
    energyToFullKWh <= 0.05 &&
    canStepNow
) {
    priority = "import_relief";
    reason = `import avg1m ${round(importAvg1mW, 0)}W`;

    targetChargeA = clamp(targetChargeA - cfg.optimizationRampA, cfg.minChargeA, cfg.maxChargeA);
    state.lastStepChangeMs = nowMs;
    changedByStep = true;
}

// battery full and no active voltage issue -> do not keep asking for charge current
if (
    socPct >= cfg.batteryNearFullSocPct &&
    gridVoltageAvg < cfg.highAvgV &&
    priority !== "voltage_protection" &&
    !state.voltageProtectionActive
) {
    targetChargeA = 0;
}

// night behavior: do not control
if (!isDaylightWindow && priority !== "voltage_protection") {
    priority = "night_idle";
    reason = "waiting for sunrise";
}

targetChargeA = clamp(
    roundToStepA(targetChargeA, cfg.stepA, "nearest"),
    cfg.minChargeA,
    cfg.maxChargeA
);

state.targetChargeA = targetChargeA;
state.initialized = true;

/*** ---------------- NIGHT DISCHARGE ADVICE ---------------- ***/
const recommendedNightDischargeKWh = Math.max(
    round(state.estimatedCurtailedTodayKWh, 2),
    round(recommendedNightDischargeKWhForecast, 2)
);

const recommendedNightDischargeReason =
    state.estimatedCurtailedTodayKWh >= recommendedNightDischargeKWhForecast
        ? "today_curtailment"
        : "tomorrow_forecast";

/*** ---------------- STATUS ---------------- ***/
let fill = "green";
let shape = "ring";

if (priority === "voltage_protection") {
    fill = "red";
    shape = "dot";
} else if (priority === "headroom_reservation") {
    fill = "yellow";
    shape = "dot";
} else if (priority.indexOf("battery_schedule") === 0) {
    fill = "yellow";
    shape = "dot";
} else if (priority.indexOf("export_optimization") === 0) {
    fill = "blue";
    shape = "dot";
} else if (priority === "forecast_planning") {
    fill = "yellow";
    shape = "ring";
} else if (priority === "night_idle") {
    fill = "grey";
    shape = "ring";
}

let statusText =
    `${priority} | fc:${activeScenario} | A:${targetChargeA} | V:${round(gridVoltageAvg,1)} | ` +
    `SOC:${round(socPct,0)} | G:${round(gridPowerAvg1mW,0)}W`;

if (statusText.length > cfg.statusMaxLen) {
    statusText = statusText.slice(0, cfg.statusMaxLen);
}

node.status({ fill, shape, text: statusText });

/*** ---------------- OUTPUTS ---------------- ***/
let controlMsg = null;

const isActiveControlPriority = (
    priority === "voltage_protection" ||
    priority === "headroom_reservation" ||
    priority === "battery_schedule" ||
    priority === "battery_schedule_urgent" ||
    priority === "export_optimization_absorb" ||
    priority === "export_optimization_relax" ||
    priority === "import_relief" ||
    priority === "forecast_planning"
);

const shouldSendControl =
    isDaylightWindow &&
    (
        (state.lastSentTargetChargeA !== targetChargeA && isActiveControlPriority) ||
        (state.lastSentTargetChargeA !== null && state.lastSentTargetChargeA !== targetChargeA)
    );

if (shouldSendControl) {
    controlMsg = {
        topic: "smart_export_control",
        payload: targetChargeA
    };
    state.lastSentTargetChargeA = targetChargeA;
}

const debugPayload = {
    smart_export_control: {
        function_version: cfg.functionVersion,
        context_key: CTX_KEY,
        priority,
        reason,
        is_daylight_window: isDaylightWindow,
        target_max_charge_current_a: targetChargeA,
        current_configured_max_charge_current_a: batteryMaxChargeCurrentA,
        changed_by_step: changedByStep,

        forecast: {
            selected_scenario: activeScenario,
            selected_power_field: activePowerField,
            selected_energy_field: activeEnergyField,
            produced_today_kwh: round(todayPvProductionKWh, 2),
            matched_cumulative_forecast_kwh: round(activeScenarioInfo.cumulativeForecastKWh, 2),
            scenario_error_kwh: round(activeScenarioInfo.errorKWh, 2),
            candidates: activeScenarioInfo.candidates || [],
            remaining_today_forecast_kwh: round(remainingTodayForecastKWh, 2),
            remaining_to_fullby_forecast_kwh: round(remainingToFullByForecastKWh, 2),
            current_forecast_pv_w: round(currentForecastPvW, 0),
            current_forecast_charge_a: round(currentForecastChargeA, 0),
            remaining_peak_window_kwh: round(remainingPeakWindowKWh, 2),
            solcast_remaining_today_kwh_sensor: round(solcastRemainingTodayKWh, 2),
            solcast_power_in_30m_w: round(solcastPowerIn30mW, 0),
            solcast_power_in_1h_w: round(solcastPowerIn1hW, 0)
        },

        voltage_protection: {
            grid_status: gridStatus,
            voltage_avg_v: round(gridVoltageAvg, 2),
            voltage_min_v: round(gridVoltageMin, 2),
            voltage_max_v: round(gridVoltageMax, 2),
            high_avg_threshold_v: cfg.highAvgV,
            low_avg_threshold_v: cfg.lowAvgV,
            can_step_now: canStepNow
        },

        headroom_reservation: {
            desired_reserve_kwh: round(desiredReserveKWh, 2),
            reserve_gap_kwh: round(reserveGapKWh, 2),
            free_battery_room_kwh: round(freeBatteryRoomKWh, 2),
            max_allowed_by_headroom_a: round(maxAllowedByHeadroomA, 0),
            peak_still_ahead: !!peakStillAhead,
            in_peak_window: !!inPeakWindow,
            peak_done: !!peakDone
        },

        battery_schedule: {
            battery_soc_pct: round(socPct, 2),
            battery_capacity_kwh: round(batteryCapacityKWh, 2),
            stored_energy_kwh: round(storedEnergyKWh, 2),
            energy_to_full_kwh: round(energyToFullKWh, 2),
            battery_voltage_v: round(batteryVoltageV, 2),
            required_schedule_charge_a: round(requiredScheduleChargeA, 0),
            schedule_floor_a: round(scheduleFloorA, 0),
            schedule_cap_a: round(scheduleCapA, 0),
            can_likely_fill_before_deadline: canLikelyFillBeforeDeadline,
            export_optimization_allowed: exportOptimizationAllowed,
            full_by_time: fullByMs ? formatLocalDateTime(fullByMs) : null,
            hours_to_full_by: round(hoursToFullBy, 2),
            schedule_load_base_w: round(scheduleLoadBaseW, 0),
            forecast_surplus_now_w: round(forecastSurplusNowW, 0)
        },

        export_optimization: {
            export_ceiling_w: round(exportCeilingW, 0),
            usable_export_target_w: round(usableExportTargetW, 0),
            grid_power_w: round(gridPowerW, 0),
            grid_power_avg_1m_w: round(gridPowerAvg1mW, 0),
            grid_power_avg_5m_w: round(gridPowerAvg5mW, 0),
            export_now_w: round(exportNowW, 0),
            export_avg_1m_w: round(exportAvg1mW, 0),
            export_avg_5m_w: round(exportAvg5mW, 0),
            import_avg_1m_w: round(importAvg1mW, 0),
            export_pressure_high: exportPressureHigh,
            import_pressure_high: importPressureHigh,
            work_mode: workMode
        },

        site_power: {
            pv_power_w: round(pvPowerW, 0),
            battery_power_w: round(batteryPowerW, 0),
            battery_power_avg_1m_w: round(batteryPowerAvg1mW, 0),
            battery_current_a: round(batteryCurrentA, 2),
            battery_current_avg_1m_a: round(batteryCurrentAvg1mA, 2),
            load_power_w: round(loadPowerW, 0),
            load_avg_1m_power_w: round(loadPowerAvg1mW, 0),
            load_avg_5m_power_w: round(loadPowerAvg5mW, 0)
        },

        peak_window: {
            in_peak_window: inPeakWindow,
            peak_kw: round(peakWindow.peakKw, 2),
            start: peakWindow.startMs ? formatLocalDateTime(peakWindow.startMs) : null,
            end: peakWindow.endMs ? formatLocalDateTime(peakWindow.endMs) : null
        },

        forecast_planning: {
            forecast_planning_export_ceiling_w: round(forecastPlanningExportCeilingW, 0),
            forecast_planning_export_headroom_ratio: forecastPlanningExportHeadroomRatio,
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
            recommended_night_discharge_kwh_from_forecast: round(recommendedNightDischargeKWhForecast, 2)
        },

        waste_tracking: {
            estimated_curtailed_today_kwh: round(state.estimatedCurtailedTodayKWh, 2),
            recommended_night_discharge_kwh: round(recommendedNightDischargeKWh, 2),
            recommended_night_discharge_reason: recommendedNightDischargeReason
        },

        daily_energy: {
            today_pv_production_kwh: round(todayPvProductionKWh, 2),
            today_battery_charge_kwh: round(todayBatteryChargeKWh, 2),
            today_grid_export_kwh: round(gridTodayExportKWh, 2),
            today_grid_import_kwh: round(gridTodayImportKWh, 2)
        },

        timestamps: {
            now: formatLocalDateTime(nowMs),
            sunset: sunsetMs ? formatLocalDateTime(sunsetMs) : null,
            next_rising: nextRisingMs ? formatLocalDateTime(nextRisingMs) : null
        }
    }
};

const fullDebugPayload = {
    smart_export_control: {
        ...debugPayload.smart_export_control
    }
};

const filteredDebugPayload =
    buildDebugPayload(cfg.debugMode, fullDebugPayload);

let debugMsg = null;

if (filteredDebugPayload) {

    const signaturePayload =
        JSON.parse(JSON.stringify(filteredDebugPayload));

    if (
        signaturePayload.smart_export_control &&
        signaturePayload.smart_export_control.timestamps
    ) {
        delete signaturePayload.smart_export_control.timestamps.now;
    }

    const debugSignature = stableStringify(signaturePayload);

    if (state.lastDebugSignature !== debugSignature) {

        debugMsg = {
            topic: "smart_export_control_debug",
            payload: filteredDebugPayload
        };

        state.lastDebugSignature = debugSignature;
    }
}

context.set(CTX_KEY, state);
return [controlMsg, debugMsg];