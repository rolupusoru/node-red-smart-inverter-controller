// Node-RED function node: System Workmode Controller
// Node id: 030ffcce2ddf653b
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

const DAY_MODE = "Zero Export To Load";
const NIGHT_MODE = "Export First";

const DAY_EXPORT_POWER = 7500;
const NIGHT_EXPORT_POWER =1800;

const BATTERY_FULL_SOC = 100;
const MIN_CAPACITY_KWH = 0.1;

// Dynamic deadband based on battery capacity
const SOC_STEP_PERCENT = 1;   // 1% SOC step
const ENTER_MULTIPLIER = 2;   // enter forced mode at 2 x 1% energy
const EXIT_MULTIPLIER  = 4;   // exit forced mode at 4 x 1% energy

// Sequencing / readback tuning
const WORK_MODE_DELAY_MS = 5000;          // actual delay node between setters
const POST_DELAY_SETTLE_MS = 4000;        // extra settle time after delayed work mode write
const COMMAND_GRACE_MS = WORK_MODE_DELAY_MS + POST_DELAY_SETTLE_MS;

const EXPORT_POWER_TOLERANCE_W = 1;
const REAPPLY_MIN_INTERVAL_MS = 15000;

// --------------------------------------------------
// Inputs
// --------------------------------------------------
const sun = msg.payload?.sun || {};
const solcast = msg.payload?.solcast || {};
const battery = msg.payload?.battery || {};
const inverter = msg.payload?.inverter || {};

// --------------------------------------------------
// Time / day-night
// --------------------------------------------------
const nextRising = Date.parse(sun.sun_next_rising || "");
const nextSetting = Date.parse(sun.sun_next_setting || "");

if (isNaN(nextRising) || isNaN(nextSetting)) {
    node.status({ fill: "grey", shape: "ring", text: "☀️ waiting for valid sun data" });
    return null;
}

const isDay = nextSetting < nextRising;

// --------------------------------------------------
// Inputs for shortage decision
// --------------------------------------------------
const batterySoc = Number(battery.deye_battery);
const batteryCapacityKwh = Number(battery.deye_battery_capacity);
const remainingSolarKwh = Number(solcast.solcast_pv_forecast_forecast_remaining_today);

// --------------------------------------------------
// Actual inverter readback already present in payload
// --------------------------------------------------
const actualWorkMode = typeof inverter.deye_work_mode === "string"
    ? inverter.deye_work_mode
    : null;

const actualExportPowerParsed = Number(inverter.deye_export_surplus_power);
const actualExportPower = isFinite(actualExportPowerParsed)
    ? actualExportPowerParsed
    : null;

const validBatterySoc = isFinite(batterySoc);
const validBatteryCapacity = isFinite(batteryCapacityKwh) && batteryCapacityKwh >= MIN_CAPACITY_KWH;
const validRemainingSolar = isFinite(remainingSolarKwh);

// --------------------------------------------------
// Shortage / deadband / latch
// --------------------------------------------------
let batteryNeedKwh = null;
let shortageKwh = null;
let onePercentKwh = null;
let enterMarginKwh = null;
let exitMarginKwh = null;

// Hold previous latch unless valid daytime data proves a state change
let forceExportFirstLatched = context.get("forceExportFirstLatched") || false;

if (validBatterySoc && validBatteryCapacity && validRemainingSolar) {
    const missingPct = Math.max(0, BATTERY_FULL_SOC - batterySoc);

    batteryNeedKwh = batteryCapacityKwh * (missingPct / 100);
    shortageKwh = batteryNeedKwh - remainingSolarKwh;

    onePercentKwh = batteryCapacityKwh * (SOC_STEP_PERCENT / 100);
    enterMarginKwh = onePercentKwh * ENTER_MULTIPLIER;
    exitMarginKwh  = onePercentKwh * EXIT_MULTIPLIER;

    if (isDay) {
        if (!forceExportFirstLatched) {
            if (remainingSolarKwh < (batteryNeedKwh - enterMarginKwh)) {
                forceExportFirstLatched = true;
            }
        } else {
            if (remainingSolarKwh > (batteryNeedKwh + exitMarginKwh)) {
                forceExportFirstLatched = false;
            }
        }
    } else {
        forceExportFirstLatched = false;
    }
} else {
    // Keep previous protective latch on invalid data
}

context.set("forceExportFirstLatched", forceExportFirstLatched);

// --------------------------------------------------
// Desired state
// --------------------------------------------------
let desiredWorkMode;
let desiredExportPower;
let decisionReason;

if (isDay) {
    if (forceExportFirstLatched) {
        desiredWorkMode = NIGHT_MODE;            // Export First
        desiredExportPower = NIGHT_EXPORT_POWER; // 25W
        decisionReason = "solar_shortage_latched";
    } else {
        desiredWorkMode = DAY_MODE;              // Zero Export To Load
        desiredExportPower = DAY_EXPORT_POWER;   // 7500W
        decisionReason = "day";
    }
} else {
    desiredWorkMode = NIGHT_MODE;                // Export First
    desiredExportPower = NIGHT_EXPORT_POWER;     // 25W
    decisionReason = "night";
}

// Hard safety clamp
if (decisionReason === "solar_shortage_latched") {
    desiredWorkMode = NIGHT_MODE;
    desiredExportPower = NIGHT_EXPORT_POWER;
}

// --------------------------------------------------
// Previous desired state
// --------------------------------------------------
const initialized = context.get("initialized") || false;
const prevDesiredWorkMode = flow.get("system_workmode");
const prevDesiredExportPower = Number(flow.get("export_surplus_power"));
const prevDecisionReason = flow.get("system_workmode_reason");

const desiredChanged = !(
    initialized &&
    prevDesiredWorkMode === desiredWorkMode &&
    Number(prevDesiredExportPower) === Number(desiredExportPower) &&
    prevDecisionReason === decisionReason
);

// --------------------------------------------------
// Command in-flight tracking
// --------------------------------------------------
const now = Date.now();

let commandInFlightUntil = Number(context.get("commandInFlightUntil") || 0);
const inGraceWindow = now < commandInFlightUntil;

// If desired state changed, a new two-step command sequence will start now.
// Export power is sent immediately, work mode follows after 5 seconds.
// Keep a grace window long enough to cover the intentional mismatch.
if (desiredChanged) {
    commandInFlightUntil = now + COMMAND_GRACE_MS;
    context.set("commandInFlightUntil", commandInFlightUntil);
}

const newInGraceWindow = now < commandInFlightUntil;

// --------------------------------------------------
// Compare desired vs actual inverter state
// --------------------------------------------------
const exportPowerMatches =
    (actualExportPower !== null) &&
    (Math.abs(actualExportPower - desiredExportPower) <= EXPORT_POWER_TOLERANCE_W);

const workModeMatches =
    (actualWorkMode !== null) &&
    (actualWorkMode === desiredWorkMode);

// During grace window, do not treat work mode mismatch as drift yet,
// because the flow intentionally delays the work mode setter by 5 seconds.
// But export power should usually update first, so we can still observe it.
let driftDetected = false;
let driftReason = "none";

if (!newInGraceWindow) {
    if (!exportPowerMatches || !workModeMatches) {
        driftDetected = true;
        driftReason = !exportPowerMatches && !workModeMatches
            ? "power_and_mode_mismatch"
            : (!exportPowerMatches ? "power_mismatch" : "mode_mismatch");
    }
} else {
    // Grace window active:
    // only treat it as drift if export power is wrong AND enough time has passed
    // for the immediate first setter to have taken effect.
    const powerOnlyGraceMs = 3000;
    const powerCheckAllowed = now >= (commandInFlightUntil - COMMAND_GRACE_MS + powerOnlyGraceMs);

    if (powerCheckAllowed && !exportPowerMatches) {
        driftDetected = true;
        driftReason = "power_mismatch_during_grace";
    }
}

// --------------------------------------------------
// Reapply throttling
// --------------------------------------------------
const lastReapplyTs = Number(context.get("lastReapplyTs") || 0);
const reapplyAllowed = (now - lastReapplyTs) >= REAPPLY_MIN_INTERVAL_MS;

// Emit if:
// 1. desired state changed, or
// 2. drift exists outside allowed sequencing/grace constraints and reapply is allowed
const shouldEmit = desiredChanged || (driftDetected && reapplyAllowed);

// --------------------------------------------------
// Helpers
// --------------------------------------------------
function fmt(ms) {
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
}

function fmtKwh(v) {
    return isFinite(v) ? v.toFixed(2) : "?";
}

const nextSwitchTs = isDay ? nextSetting : nextRising;
const remainingMs = Math.max(0, nextSwitchTs - now);

// --------------------------------------------------
// Status
// --------------------------------------------------
let statusText = `${isDay ? "☀️ Day" : "🌙 Night"} | want ${desiredExportPower}W ${desiredWorkMode}`;
statusText += ` | have ${actualExportPower !== null ? actualExportPower : "?"}W ${actualWorkMode || "?"}`;

if (isDay && validRemainingSolar && batteryNeedKwh !== null) {
    statusText += ` | PVleft ${fmtKwh(remainingSolarKwh)}kWh`;
    statusText += ` | BattNeed ${fmtKwh(batteryNeedKwh)}kWh`;

    if (shortageKwh !== null) {
        statusText += ` | Δ ${fmtKwh(shortageKwh)}kWh`;
    }

    if (enterMarginKwh !== null && exitMarginKwh !== null) {
        statusText += ` | DB ${fmtKwh(enterMarginKwh)}/${fmtKwh(exitMarginKwh)}kWh`;
    }

    if (forceExportFirstLatched) {
        statusText += ` | latch ON`;
    }
}

if (newInGraceWindow) {
    statusText += ` | seq wait ${Math.ceil((commandInFlightUntil - now) / 1000)}s`;
}

if (driftDetected) {
    statusText += reapplyAllowed ? ` | drift ${driftReason} -> reapply` : ` | drift ${driftReason} -> wait`;
}

statusText += ` | next in ${fmt(remainingMs)}`;

node.status({
    fill: driftDetected ? "red" : (forceExportFirstLatched ? "blue" : (isDay ? "yellow" : "grey")),
    shape: "dot",
    text: statusText
});

if (!shouldEmit) {
    return null;
}

// --------------------------------------------------
// Persist desired state
// --------------------------------------------------
context.set("initialized", true);
flow.set("system_workmode", desiredWorkMode);
flow.set("export_surplus_power", desiredExportPower);
flow.set("system_workmode_reason", decisionReason);

if (driftDetected && reapplyAllowed) {
    context.set("lastReapplyTs", now);
}

// --------------------------------------------------
// Outputs for downstream setter nodes
// --------------------------------------------------
msg.payload = desiredExportPower;   // Export Surplus Power setter
msg.workMode = desiredWorkMode;     // Work Mode setter (after 5s delay)

msg.decision = {
    isDay,
    reason: decisionReason,

    battery_soc: validBatterySoc ? batterySoc : null,
    battery_capacity_kwh: validBatteryCapacity ? batteryCapacityKwh : null,
    battery_need_kwh: batteryNeedKwh,
    remaining_solar_kwh: validRemainingSolar ? remainingSolarKwh : null,
    shortage_kwh: shortageKwh,

    one_percent_kwh: onePercentKwh,
    enter_margin_kwh: enterMarginKwh,
    exit_margin_kwh: exitMarginKwh,

    force_export_first_latched: forceExportFirstLatched,

    desired_work_mode: desiredWorkMode,
    desired_export_power: desiredExportPower,

    actual_work_mode: actualWorkMode,
    actual_export_power: actualExportPower,

    work_mode_matches: workModeMatches,
    export_power_matches: exportPowerMatches,

    desired_changed: desiredChanged,
    drift_detected: driftDetected,
    drift_reason: driftReason,

    command_in_flight_until: commandInFlightUntil,
    in_grace_window: newInGraceWindow,
    command_grace_ms: COMMAND_GRACE_MS,
    work_mode_delay_ms: WORK_MODE_DELAY_MS,
    post_delay_settle_ms: POST_DELAY_SETTLE_MS,

    reapply_allowed: reapplyAllowed,
    reapply_min_interval_ms: REAPPLY_MIN_INTERVAL_MS
};

return msg;