// Node-RED function node: Battery Scheduling
// Node id: 94951701340efd0e
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/******************************************************************************
 * Battery Scheduling 
 * ----------------------------------------------------------------------------
 * Input:
 *   msg.topic = "battery_scheduling_input"
 *   msg.payload = compact scheduler handoff object
 *
 * Output:
 *   msg.topic = "battery_scheduling"
 *   msg.payload = {
 *     minimum_charge_current_a,
 *     energy_to_full_kwh,
 *     full_by_time,
 *     hours_to_full_by,
 *     status
 *   }
 *
 * State machine:
 *   idle
 *   reserve_preparation
 *   schedule_tracking
 *   schedule_urgent
 *   max_charge_request
 *   full
 *
 ******************************************************************************/

/*** ---------------- CONFIG ---------------- ***/
const cfg = {
    minChargeA: 0,
    maxChargeA: 185,
    stepA: 10,

    batteryFullSocPct: 100.0,
    batteryNearFullSocPct: 99.0,
    fullBySafetyFactor: 1.05,

    schedulePeakBoostA: 10,

    reservePeakEnergyRatio: 0.30,
    reservePeakEnergyCapKWh: 4.0,
    reservePeakEnergyFloorKWh: 1.0,
    reserveDisabledSocPct: 96.0,
    postPeakReleaseRatio: 0.25,

    defaultBatteryV: 53.2,

    cellBalanceVoltageThresholdV: 56.0,
    cellBalanceChargeCurrentA: 10
};

/*** ---------------- HELPERS ---------------- ***/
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

function formatClock(ms) {
    if (!ms) return "--:--";
    const d = new Date(ms);
    return d.toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
    });
}

function currentNeededForEnergyByDeadline(energyKWh, hoursLeft, battV) {
    if (energyKWh <= 0 || hoursLeft <= 0 || battV <= 0) return 0;
    const avgPowerW = (energyKWh * 1000) / hoursLeft;
    return avgPowerW / battV;
}

function roundToStepA(valueA, stepA, mode) {
    if (stepA <= 0) return valueA;
    if (mode === "down") return Math.floor(valueA / stepA) * stepA;
    if (mode === "up") return Math.ceil(valueA / stepA) * stepA;
    return Math.round(valueA / stepA) * stepA;
}

function avgCurrentFromSlot(slot, battV) {
    if (battV <= 0 || !slot) return 0;

    const durationMin = num(slot.duration_min, 0);
    const durationH = durationMin > 0 ? (durationMin / 60) : 0;

    const forecastKWh = num(slot.forecast_kwh, 0);
    const forecastKW = num(slot.forecast_kw, 0);

    // Prefer forecast_kwh over duration if available, because it already
    // reflects the slot-integrated energy.
    if (forecastKWh > 0 && durationH > 0) {
        return (forecastKWh * 1000) / durationH / battV;
    }

    if (forecastKW > 0) {
        return (forecastKW * 1000) / battV;
    }

    return 0;
}

function buildForecastProfileSlots(detailedForecast, windowStartMs, windowEndMs, battV) {
    const out = [];

    if (!Array.isArray(detailedForecast) || !detailedForecast.length) return out;
    if (!(windowEndMs > windowStartMs) || battV <= 0) return out;

    for (const slot of detailedForecast) {
        const slotStartMs = toMs(slot.period_start);
        const slotEndMs = toMs(slot.period_end);

        if (!(slotEndMs > slotStartMs)) continue;

        const overlapStartMs = Math.max(windowStartMs, slotStartMs);
        const overlapEndMs = Math.min(windowEndMs, slotEndMs);

        if (!(overlapEndMs > overlapStartMs)) continue;

        const slotDurationH = (slotEndMs - slotStartMs) / 3600000;
        const overlapDurationH = (overlapEndMs - overlapStartMs) / 3600000;
        if (slotDurationH <= 0 || overlapDurationH <= 0) continue;

        const overlapRatio = overlapDurationH / slotDurationH;
        const slotForecastKWh = Math.max(0, num(slot.forecast_kwh, 0) * overlapRatio);
        const slotAvgCurrentA = avgCurrentFromSlot(slot, battV);

        out.push({
            start_ms: overlapStartMs,
            end_ms: overlapEndMs,
            duration_h: overlapDurationH,
            forecast_kwh: slotForecastKWh,
            avg_current_a: Math.max(0, slotAvgCurrentA)
        });
    }

    return out;
}

function energyDeliveredByFloorA(floorA, profileSlots, battV) {
    if (floorA <= 0 || battV <= 0 || !Array.isArray(profileSlots) || !profileSlots.length) return 0;

    let totalKWh = 0;

    for (const slot of profileSlots) {
        const durationH = num(slot.duration_h, 0);
        const availableCurrentA = Math.max(0, num(slot.avg_current_a, 0));
        if (durationH <= 0 || availableCurrentA <= 0) continue;

        const effectiveCurrentA = Math.min(floorA, availableCurrentA);
        totalKWh += (effectiveCurrentA * battV * durationH) / 1000;
    }

    return totalKWh;
}

function minimumFloorFromProfile(requiredKWh, profileSlots, battV, minA, maxA, stepA) {
    if (requiredKWh <= 0 || battV <= 0) return 0;
    if (!Array.isArray(profileSlots) || !profileSlots.length) return null;
    if (stepA <= 0 || maxA < minA) return null;

    for (let floorA = minA; floorA <= maxA; floorA += stepA) {
        const deliveredKWh = energyDeliveredByFloorA(floorA, profileSlots, battV);
        if (deliveredKWh >= requiredKWh) {
            return floorA;
        }
    }

    return maxA;
}

function totalForecastEnergyKWh(profileSlots) {
    if (!Array.isArray(profileSlots) || !profileSlots.length) return 0;
    let total = 0;
    for (const slot of profileSlots) {
        total += Math.max(0, num(slot.forecast_kwh, 0));
    }
    return total;
}

/*** ---------------- INPUT ---------------- ***/
const inp = msg.payload || {};

if (!inp.today || !inp.flags || !inp.timestamps || !inp.battery) {
    node.status({
        fill: "red",
        shape: "ring",
        text: "Battery Scheduling v2.1.0: missing battery_scheduling_input"
    });
    return null;
}

const nowMs = Date.now();

const socPct = num(inp.battery.battery_soc_pct, 0);
const batteryCapacityKWh = num(inp.battery.battery_capacity_kwh, 0);
const batteryVoltageV = num(inp.battery.battery_voltage_v, cfg.defaultBatteryV);

const isDaylightWindow = !!inp.flags.is_daylight_window;
const inPeakWindow = !!inp.flags.in_peak_window;
const peakStillAhead = !!inp.flags.peak_still_ahead;
const peakDone = !!inp.flags.peak_done;

const fullByMs = toMs(inp.timestamps.full_by);

const remainingTodayForecastKWh = num(inp.today.remaining_today_forecast_kwh, 0);
const remainingToFullByForecastKWh = num(inp.today.remaining_to_fullby_forecast_kwh, 0);
const currentForecastChargeAInput = num(inp.today.current_forecast_charge_a, 0);
const remainingPeakWindowKWh = num(inp.today.remaining_peak_window_kwh, 0);
const detailedForecastKWh = Array.isArray(inp.today.detailed_forecast_kwh) ? inp.today.detailed_forecast_kwh : [];

/*** ---------------- CORE BATTERY METRICS ---------------- ***/
const energyToFullKWh = clamp(
    ((cfg.batteryFullSocPct - socPct) / 100) * batteryCapacityKWh,
    0,
    batteryCapacityKWh
);
let hoursToFullBy = 0;
if (fullByMs && fullByMs > nowMs) {
    hoursToFullBy = (fullByMs - nowMs) / 3600000;
}

let currentForecastChargeA = roundToStepA(currentForecastChargeAInput, cfg.stepA, "down");
currentForecastChargeA = clamp(currentForecastChargeA, cfg.minChargeA, cfg.maxChargeA);

/*** ---------------- FORECAST PROFILE UNTIL DEADLINE ---------------- ***/
const profileSlotsToFullBy = buildForecastProfileSlots(
    detailedForecastKWh,
    nowMs,
    fullByMs && fullByMs > nowMs ? fullByMs : nowMs,
    batteryVoltageV
);

const profiledForecastToFullByKWh = totalForecastEnergyKWh(profileSlotsToFullBy);

let requiredScheduleChargeA = 0;
if (hoursToFullBy > 0 && energyToFullKWh > 0) {
    const targetEnergyKWh = energyToFullKWh * cfg.fullBySafetyFactor;

    const profiledFloorA = minimumFloorFromProfile(
        targetEnergyKWh,
        profileSlotsToFullBy,
        batteryVoltageV,
        cfg.minChargeA,
        cfg.maxChargeA,
        cfg.stepA
    );

    if (profiledFloorA !== null) {
        requiredScheduleChargeA = profiledFloorA;
    } else {
        requiredScheduleChargeA = currentNeededForEnergyByDeadline(
            targetEnergyKWh,
            hoursToFullBy,
            batteryVoltageV
        );
    }
}
requiredScheduleChargeA = roundToStepA(requiredScheduleChargeA, cfg.stepA, "up");
requiredScheduleChargeA = clamp(requiredScheduleChargeA, cfg.minChargeA, cfg.maxChargeA);

/*** ---------------- PEAK HEADROOM PLANNING ---------------- ***/
let desiredReserveKWh = 0;

if (socPct < cfg.reserveDisabledSocPct) {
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

desiredReserveKWh = clamp(desiredReserveKWh, 0, batteryCapacityKWh);
const reserveGapKWh = Math.max(0, desiredReserveKWh - energyToFullKWh);

let reserveAwareMinChargeA = 0;

// If reserve target is already satisfied, do not ask for extra schedule current here.
// Governor can still route energy to battery for other higher-priority reasons.
if (reserveGapKWh <= 0.01) {
    const usableRoomAboveReserveKWh = Math.max(0, energyToFullKWh - desiredReserveKWh);

    if (fullByMs && fullByMs > nowMs && usableRoomAboveReserveKWh > 0) {
        const reserveTargetKWh = usableRoomAboveReserveKWh;

        const profiledReserveFloorA = minimumFloorFromProfile(
            reserveTargetKWh,
            profileSlotsToFullBy,
            batteryVoltageV,
            cfg.minChargeA,
            cfg.maxChargeA,
            cfg.stepA
        );

        if (profiledReserveFloorA !== null) {
            reserveAwareMinChargeA = profiledReserveFloorA;
        } else {
            reserveAwareMinChargeA = currentNeededForEnergyByDeadline(
                reserveTargetKWh,
                Math.max(0.25, hoursToFullBy),
                batteryVoltageV
            );
        }
    } else {
        reserveAwareMinChargeA = currentForecastChargeA;
    }
}

reserveAwareMinChargeA = roundToStepA(reserveAwareMinChargeA, cfg.stepA, "up");
reserveAwareMinChargeA = clamp(reserveAwareMinChargeA, cfg.minChargeA, cfg.maxChargeA);

/*** ---------------- STATE MACHINE ---------------- ***/
let minimumChargeCurrentA = 0;
let status = "idle";

const isFull = energyToFullKWh <= 0.01 || socPct >= cfg.batteryNearFullSocPct;
const hasDeadlineAhead = !!(fullByMs && fullByMs > nowMs);

// Prefer the slot-based number when we have a profile; otherwise fall back.
const effectiveForecastToFullByKWh =
    profiledForecastToFullByKWh > 0 ? profiledForecastToFullByKWh : remainingToFullByForecastKWh;

const canLikelyFillBeforeDeadline =
    effectiveForecastToFullByKWh >= (energyToFullKWh * 0.90);

const forecastInsufficientForFull =
    remainingTodayForecastKWh < energyToFullKWh;

const phase = inPeakWindow ? "peak" : (peakDone ? "after_peak" : "morning");
const afterPeakForecastKWh = phase === "after_peak"
    ? remainingTodayForecastKWh
    : Math.max(0, remainingTodayForecastKWh - remainingPeakWindowKWh);
const afterPeakInsufficient = afterPeakForecastKWh < (energyToFullKWh * 0.90);
const peakCanRecoverShortfall = remainingPeakWindowKWh >= Math.max(0, (energyToFullKWh * cfg.fullBySafetyFactor) - afterPeakForecastKWh);

if (isFull) {
    minimumChargeCurrentA = 0;
    status = "full";
} else if (!isDaylightWindow) {
    minimumChargeCurrentA = 0;
    status = "idle";
} else if (phase === "morning") {
    // Never use peak recovery as a defer signal when an explicit full_by deadline is still ahead.
    // remainingPeakWindowKWh includes energy that can arrive after a pre-peak deadline.
    const morningCanDeferToPeak = hasDeadlineAhead
        ? canLikelyFillBeforeDeadline
        : (canLikelyFillBeforeDeadline || peakCanRecoverShortfall);

    if (morningCanDeferToPeak) {
        minimumChargeCurrentA = 0;
        status = "morning_defer_to_peak";
    } else if (forecastInsufficientForFull && energyToFullKWh > 0.01) {
        minimumChargeCurrentA = requiredScheduleChargeA;
        status = "morning_last_resort";
    } else {
        minimumChargeCurrentA = requiredScheduleChargeA;
        status = "schedule_tracking";
    }
} else if (phase === "peak") {
    minimumChargeCurrentA = Math.max(
        requiredScheduleChargeA,
        clamp(currentForecastChargeA + cfg.schedulePeakBoostA, cfg.minChargeA, cfg.maxChargeA)
    );

    if (afterPeakInsufficient && energyToFullKWh > 0.01) {
        minimumChargeCurrentA = Math.max(minimumChargeCurrentA, requiredScheduleChargeA + cfg.schedulePeakBoostA);
        status = "peak_priority_boost";
    } else {
        status = "peak_priority";
    }
} else {
    if (forecastInsufficientForFull && energyToFullKWh > 0.01) {
        minimumChargeCurrentA = cfg.maxChargeA;
        status = "after_peak_max_charge";
    } else if (hasDeadlineAhead && energyToFullKWh > 0.01) {
        minimumChargeCurrentA = requiredScheduleChargeA;
        status = "after_peak_catchup";
    } else {
        const reservePreparationActive =
            desiredReserveKWh > 0 &&
            reserveGapKWh <= 0.01;

        if (reservePreparationActive) {
            minimumChargeCurrentA = reserveAwareMinChargeA;
            status = "reserve_preparation";
        } else {
            minimumChargeCurrentA = 0;
            status = "idle";
        }
    }
}

minimumChargeCurrentA = roundToStepA(minimumChargeCurrentA, cfg.stepA, "up");
minimumChargeCurrentA = clamp(minimumChargeCurrentA, cfg.minChargeA, cfg.maxChargeA);

/*** ---------------- CELL BALANCING OVERRIDE ---------------- ***/
const cellBalancingActive =
    batteryVoltageV >= cfg.cellBalanceVoltageThresholdV &&
    minimumChargeCurrentA > 0;

if (cellBalancingActive) {
    minimumChargeCurrentA = roundToStepA(cfg.cellBalanceChargeCurrentA, cfg.stepA, "up");
    minimumChargeCurrentA = clamp(minimumChargeCurrentA, cfg.minChargeA, cfg.maxChargeA);
    status = "cell_balancing";
}

/*** ---------------- OUTPUT ---------------- ***/
msg.topic = "battery_scheduling";
msg.payload = {
    minimum_charge_current_a: round(minimumChargeCurrentA, 0),
    energy_to_full_kwh: round(energyToFullKWh, 2),
    full_by_time: fullByMs ? formatLocalDateTime(fullByMs) : null,
    hours_to_full_by: round(hoursToFullBy, 2),
    status: status
};

node.status({
    fill: "yellow",
    shape: "ring",
    text:
        `Status: ${status}` +
        ` | Charge: ${round(minimumChargeCurrentA, 0)}A` +
        ` | toFull: ${round(energyToFullKWh, 1)}kWh` +
        ` | Deadline: ${formatClock(fullByMs)}`
});

return msg;