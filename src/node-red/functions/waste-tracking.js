// Node-RED function node: Waste Tracking
// Node id: 9e1a8f4664e1e7d5
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/******************************************************************************
 * Waste Tracking v2.4.7
 * ----------------------------------------------------------------------------
 * Input:
 *   msg.payload
 *
 * Output:
 *   msg.payload.waste_tracking
 ******************************************************************************/

/*** ---------------- CONFIG ---------------- ***/
const cfg = {
    functionVersion: "2.4.7",

    // waste tracking
    curtailTrackSocPct: 98.0,
    curtailTrackMinPvW: 800,
    curtailTrackExportNearLimitRatio: 0.90,

    // battery fullness reference used by original logic
    batteryNearFullSocPct: 99.0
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

function makeContextKey(version) {
    const safeVersion = String(version || "unknown")
        .replace(/[^0-9A-Za-z._-]/g, "_")
        .replace(/\./g, "_");
    return `wasteTrackingV${safeVersion}`;
}

/*** ---------------- INPUT ---------------- ***/
const root = msg.payload || {};
const battery = root.battery || {};
const pv = root.pv || {};
const grid = root.grid || {};
const gridL1 = grid.l1 || {};
const load = root.load || {};
const loadL1 = load.l1 || {};
const inverter = root.inverter || {};

const now = new Date();
const nowMs = now.getTime();
const dayKey = now.toISOString().slice(0, 10);

const socPct = num(battery.deye_battery, 0);
const batteryPowerW = num(battery.deye_battery_power, 0);
const batteryPowerAvg1mW = num(battery.deye_battery_power_avg_1m, batteryPowerW);

const pvPowerW = num(pv.deye_pv_power, 0);

const gridPowerW = num(gridL1.power, 0);
const gridPowerAvg1mW = num(gridL1.power_avg_1m, gridPowerW);

const loadPowerW = num(loadL1.power, 0);
const loadPowerAvg1mW = num(loadL1.avg_1m_power, loadPowerW);

const exportCeilingW = num(inverter.deye_export_surplus_power, 0);

// negative grid power = export, same sign convention as original
const exportNowW = Math.max(0, -gridPowerW);
const exportAvg1mW = Math.max(0, -gridPowerAvg1mW);

/*** ---------------- STATE ---------------- ***/
const CTX_KEY = makeContextKey(cfg.functionVersion);
let state = context.get(CTX_KEY) || {
    estimatedCurtailedTodayKWh: 0,
    lastSampleMs: nowMs,
    lastResetDayKey: ""
};

if (state.lastResetDayKey !== dayKey) {
    state.estimatedCurtailedTodayKWh = 0;
    state.lastResetDayKey = dayKey;
}

/*** ---------------- WASTE TRACKING ---------------- ***/
const dtHours = Math.max(0, (nowMs - (state.lastSampleMs || nowMs)) / 3600000);
state.lastSampleMs = nowMs;

let likelyCurtail = false;
let batteryChargeAbsorbW = 0;
let exportAllowanceLeftW = 0;
let approxExcessW = 0;
let sampleAddedKWh = 0;

if (dtHours > 0) {
    likelyCurtail = (
        socPct >= cfg.curtailTrackSocPct &&
        pvPowerW >= cfg.curtailTrackMinPvW &&
        (
            (exportCeilingW > 0 && exportAvg1mW >= exportCeilingW * cfg.curtailTrackExportNearLimitRatio) ||
            (socPct >= cfg.batteryNearFullSocPct && Math.abs(batteryPowerAvg1mW) < 300)
        )
    );

    if (likelyCurtail) {
        batteryChargeAbsorbW = Math.max(0, -batteryPowerAvg1mW);
        exportAllowanceLeftW = exportCeilingW > 0
            ? Math.max(0, exportCeilingW - exportAvg1mW)
            : 0;

        approxExcessW = Math.max(
            0,
            pvPowerW - loadPowerAvg1mW - batteryChargeAbsorbW - exportAllowanceLeftW
        );

        sampleAddedKWh = (approxExcessW * dtHours) / 1000;
        state.estimatedCurtailedTodayKWh += sampleAddedKWh;
    }
}

context.set(CTX_KEY, state);

/*** ---------------- OUTPUT ---------------- ***/
msg.topic = "waste_tracking";
msg.payload = {
    function_version: cfg.functionVersion,
    context_key: CTX_KEY,

    estimated_curtailed_today_kwh: round(state.estimatedCurtailedTodayKWh, 3),

    current_sample: {
        dt_hours: round(dtHours, 6),
        likely_curtail: !!likelyCurtail,
        sample_added_kwh: round(sampleAddedKWh, 6),
        approx_excess_w: round(approxExcessW, 0),
        battery_charge_absorb_w: round(batteryChargeAbsorbW, 0),
        export_allowance_left_w: round(exportAllowanceLeftW, 0)
    },

    thresholds: {
        curtail_track_soc_pct: cfg.curtailTrackSocPct,
        curtail_track_min_pv_w: cfg.curtailTrackMinPvW,
        curtail_track_export_near_limit_ratio: cfg.curtailTrackExportNearLimitRatio,
        battery_near_full_soc_pct: cfg.batteryNearFullSocPct
    }
};

node.status({
    fill: likelyCurtail ? "yellow" : "grey",
    shape: likelyCurtail ? "dot" : "ring",
    text:
        `Waste Tracking | curtailed:${round(state.estimatedCurtailedTodayKWh, 2)}kWh` +
        ` | excess:${round(approxExcessW, 0)}W`
});

return msg;