// Node-RED function node: Grid Voltage Monitor
// Node id: 99f64309e28d8ed7
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/******************************************************************************
 * Grid Voltage Monitor
 * ----------------------------------------------------------------------------
 * Purpose:
 *   Detect grid-voltage export constraint state for the Governor.
 *
 *   This function does NOT:
 *   - track battery charge current
 *   - request current increase/decrease
 *   - apply actuator logic
 *
 *   It only reports whether export is currently limited by grid voltage.
 *
 * Input:
 *   msg.payload = merged site payload
 *
 * Output:
 *   msg.topic   = "grid_voltage_monitor"
 *   msg.payload = {
 *     voltage_protection: {
 *       function_version,
 *       priority,
 *       export_limit_active,       // true when grid is at/above upper limit
 *       export_limit_state,        // "limit" | "constrained" | "free" | "offline"
 *       release_allowed,           // true only in "free"
 *       reason,
 *       grid_status,
 *       voltage_avg_v,
 *       voltage_min_v,
 *       voltage_max_v,
 *       limit_enter_threshold_v,
 *       limit_release_threshold_v,
 *       target_upper_operating_v,
 *       timestamps: { now }
 *     }
 *   }
 ******************************************************************************/

const cfg = {
    functionVersion: "1.0.1",

    
    limitEnterThresholdV: 253.0,    // Enter export-limited condition at or above this average voltage
    limitReleaseThresholdV: 251.0,  // Allow release / export recovery only at or below this average voltage
    targetDeltaV: 1.0,              // Target operating point below the upper threshold

    statusMaxLen: 140
};

function num(v, d = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
}

function round(v, p = 2) {
    const m = Math.pow(10, p);
    return Math.round(num(v, 0) * m) / m;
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

const root = msg.payload || {};
const grid = root.grid || {};
const gridL1 = grid.l1 || {};

const nowMs = Date.now();

const gridStatus = String(grid.status || "unknown");
const voltageAvg = num(gridL1.voltage_avg, 0);
const voltageMin = num(gridL1.voltage_min, 0);
const voltageMax = num(gridL1.voltage_max, 0);

let exportLimitState = "offline";
let exportLimitActive = false;
let releaseAllowed = false;
let reason = "grid unavailable";

if (gridStatus === "on") {
    if (voltageAvg >= cfg.limitEnterThresholdV) {
        exportLimitState = "limit";
        exportLimitActive = true;
        releaseAllowed = false;
        reason = `Vavg ${round(voltageAvg, 1)} >= ${cfg.limitEnterThresholdV}`;
    } else if (voltageAvg <= cfg.limitReleaseThresholdV) {
        exportLimitState = "normal";
        exportLimitActive = false;
        releaseAllowed = true;
        reason = `Vavg ${round(voltageAvg, 1)} <= ${cfg.limitReleaseThresholdV}`;
    } else {
        exportLimitState = "constrained";
        exportLimitActive = false;
        releaseAllowed = false;
        reason = `Vavg in constrained band ${cfg.limitReleaseThresholdV}..${cfg.limitEnterThresholdV}`;
    }
}

const vp = {
    function_version: cfg.functionVersion,
    priority: "grid_voltage",

    export_limit_active: exportLimitActive,
    export_limit_state: exportLimitState,
    release_allowed: releaseAllowed,
    reason: reason,

    grid_status: gridStatus,
    voltage_avg_v: round(voltageAvg, 2),
    voltage_min_v: round(voltageMin, 2),
    voltage_max_v: round(voltageMax, 2),

    limit_enter_threshold_v: cfg.limitEnterThresholdV,
    limit_release_threshold_v: cfg.limitReleaseThresholdV,
    target_upper_operating_v: round(cfg.limitEnterThresholdV - cfg.targetDeltaV, 2)
};

let fill = "green";
let shape = "ring";

if (exportLimitState === "limit") {
    fill = "red";
    shape = "dot";
} else if (exportLimitState === "constrained") {
    fill = "yellow";
    shape = "dot";
} else if (exportLimitState === "normal") {
    fill = "green";
    shape = "dot";
} else {
    fill = "grey";
    shape = "ring";
}

let statusText =
    `State: ${exportLimitState} | Vavg: ${round(voltageAvg, 1)} | ` +
    ` L: ${cfg.limitEnterThresholdV}/${cfg.limitReleaseThresholdV}`;

if (statusText.length > cfg.statusMaxLen) {
    statusText = statusText.slice(0, cfg.statusMaxLen);
}

node.status({ fill, shape, text: statusText });

msg.topic = "grid_voltage_monitor";
msg.payload = vp;

return msg;