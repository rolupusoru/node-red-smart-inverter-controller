// Node-RED function node: Export Analysis
// Node id: 2c4482b025ef4cd4
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/******************************************************************************
 * Export Analysis v2.4.7
 * ----------------------------------------------------------------------------
 * Input:
 *   msg.payload
 *
 * Output:
 *   msg.payload.export_analysis
 ******************************************************************************/

/*** ---------------- CONFIG ---------------- ***/
const cfg = {
    functionVersion: "2.4.7",

    exportHeadroomUseRatio: 0.92,
    exportStrongMarginW: 350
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

/*** ---------------- INPUT ---------------- ***/
const root = msg.payload || {};
const grid = root.grid || {};
const gridL1 = grid.l1 || {};
const inverter = root.inverter || {};

const nowMs = Date.now();

const gridPowerW = num(gridL1.power, 0);
const gridPowerAvg1mW = num(gridL1.power_avg_1m, gridPowerW);
const gridPowerAvg5mW = num(gridL1.power_avg_5m, gridPowerAvg1mW);

const exportCeilingW = num(inverter.deye_export_surplus_power, 0);
const workMode = inverter.deye_work_mode || null;

/*** ---------------- EXPORT ANALYSIS ---------------- ***/
// negative grid power = export
const exportNowW = Math.max(0, -gridPowerW);
const exportAvg1mW = Math.max(0, -gridPowerAvg1mW);
const exportAvg5mW = Math.max(0, -gridPowerAvg5mW);

const usableExportTargetW = exportCeilingW > 0
    ? Math.max(0, exportCeilingW * cfg.exportHeadroomUseRatio)
    : 0;

const exportPressureHigh =
    exportCeilingW > 0 &&
    exportAvg1mW >= (usableExportTargetW - cfg.exportStrongMarginW);

/*** ---------------- OUTPUT ---------------- ***/
msg.topic = "export_analysis";
msg.payload = {
    function_version: cfg.functionVersion,

    metrics: {
        export_ceiling_w: round(exportCeilingW, 0),
        usable_export_target_w: round(usableExportTargetW, 0),
        grid_power_w: round(gridPowerW, 0),
        grid_power_avg_1m_w: round(gridPowerAvg1mW, 0),
        grid_power_avg_5m_w: round(gridPowerAvg5mW, 0),
        export_now_w: round(exportNowW, 0),
        export_avg_1m_w: round(exportAvg1mW, 0),
        export_avg_5m_w: round(exportAvg5mW, 0)
    },

    flags: {
        export_pressure_high: !!exportPressureHigh
    },

    config_snapshot: {
        export_headroom_use_ratio: cfg.exportHeadroomUseRatio,
        export_strong_margin_w: cfg.exportStrongMarginW
    },

    context: {
        work_mode: workMode
    }
};

node.status({
    fill: exportPressureHigh ? "yellow" : "grey",
    shape: exportPressureHigh ? "dot" : "ring",
    text:
        `Export Analysis | exp:${round(exportAvg1mW, 0)}W` +
        ` | tgt:${round(usableExportTargetW, 0)}W`
});

return msg;