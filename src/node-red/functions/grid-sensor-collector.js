// Node-RED function node: Grid Sensor Collector
// Node id: b0ebd6879ffacd22
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/*********************** CONFIG ************************/

const groupName = "grid";
const waitTime = 2000;
const VOLTAGE_WINDOW_MS = 60000;      // 1 minute rolling window
const POWER_WINDOW_1M_MS = 60000;     // 1 minute rolling window
const POWER_WINDOW_5M_MS = 300000;    // 5 minute rolling window

// Optional filter for HA entity messages only.
// Leave null if this function only receives correct inputs.
const entityFilter = null;

/********************************************************/

const bufferKey = `${groupName}_buffer`;
const timerKey = `${groupName}_timer_running`;
const voltageHistoryKey = `${groupName}_l1_voltage_history`;
const powerHistoryKey = `${groupName}_l1_power_history`;

let buffer = context.get(bufferKey) || {};
let timerRunning = context.get(timerKey) || false;

/**
 * Converts numeric strings to numbers, keeps text as-is
 */
function normalizeValue(value) {
    if (typeof value === "string" && value !== "" && !isNaN(value)) {
        return Number(value);
    }
    return value;
}

/**
 * Deep merge source into target
 */
function deepMerge(target, source) {
    Object.keys(source).forEach(key => {
        const srcVal = source[key];
        const tgtVal = target[key];

        if (
            srcVal &&
            typeof srcVal === "object" &&
            !Array.isArray(srcVal)
        ) {
            if (!tgtVal || typeof tgtVal !== "object" || Array.isArray(tgtVal)) {
                target[key] = {};
            }
            deepMerge(target[key], srcVal);
        } else {
            target[key] = srcVal;
        }
    });
}

/**
 * Recursively normalize object values
 */
function normalizeObject(obj) {
    const out = {};

    Object.keys(obj).forEach(key => {
        const val = obj[key];

        if (val && typeof val === "object" && !Array.isArray(val)) {
            out[key] = normalizeObject(val);
        } else {
            out[key] = normalizeValue(val);
        }
    });

    return out;
}

/**
 * Merge one object into buffer
 */
function mergeIntoBuffer(obj) {
    deepMerge(buffer, obj);
}

/**
 * Update rolling voltage stats for l1
 */
function updateL1VoltageStats(voltage) {
    const now = Date.now();

    let history = context.get(voltageHistoryKey) || [];

    history.push({
        t: now,
        v: voltage
    });

    history = history.filter(e => now - e.t <= VOLTAGE_WINDOW_MS);
    context.set(voltageHistoryKey, history);

    if (history.length === 0) {
        return null;
    }

    const values = history.map(e => e.v);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const avg = values.reduce((s, v) => s + v, 0) / values.length;

    return {
        l1: {
            voltage: Number(voltage.toFixed(1)),
            voltage_min: Number(min.toFixed(1)),
            voltage_max: Number(max.toFixed(1)),
            voltage_avg: Number(avg.toFixed(1))
        }
    };
}

/**
 * Update rolling power averages for l1
 */
function updateL1PowerStats(power) {
    const now = Date.now();

    let history = context.get(powerHistoryKey) || [];

    history.push({
        t: now,
        v: power
    });

    history = history.filter(e => now - e.t <= POWER_WINDOW_5M_MS);
    context.set(powerHistoryKey, history);

    if (history.length === 0) {
        return null;
    }

    const values1m = history
        .filter(e => now - e.t <= POWER_WINDOW_1M_MS)
        .map(e => e.v);

    const values5m = history
        .filter(e => now - e.t <= POWER_WINDOW_5M_MS)
        .map(e => e.v);

    const avg1m = values1m.length
        ? values1m.reduce((s, v) => s + v, 0) / values1m.length
        : power;

    const avg5m = values5m.length
        ? values5m.reduce((s, v) => s + v, 0) / values5m.length
        : power;

    return {
        l1: {
            power: Number(power.toFixed(0)),
            power_avg_1m: Number(avg1m.toFixed(0)),
            power_avg_5m: Number(avg5m.toFixed(0))
        }
    };
}

/**
 * Convert HA entity_id to future-proof structured object
 */
function mapEntityToStructuredObject(entityId, value) {
    // remove domain prefix: sensor. / binary_sensor. / number. etc.
    const key = entityId.replace(/^[^.]+\./, "");

    // special case: grid status
    if (key === "deye_grid") {
        return { status: value };
    }

    // special case: voltage with rolling stats
    if (key === "deye_grid_l1_voltage" && isFinite(Number(value))) {
        return updateL1VoltageStats(Number(value));
    }

    // special case: power with rolling averages
    if (key === "deye_grid_l1_power" && isFinite(Number(value))) {
        return updateL1PowerStats(Number(value));
    }

    // phase metrics:
    // deye_grid_l1_current
    // deye_grid_l2_current
    // deye_grid_l3_power
    const phaseMatch = key.match(/^deye_grid_(l[123])_(.+)$/i);
    if (phaseMatch) {

        const phase = phaseMatch[1].toLowerCase();
        const metric = phaseMatch[2].toLowerCase();

        let v = value;

        // precision rules
        if (metric === "current" && isFinite(Number(v))) {
            v = Number(Number(v).toFixed(1));
        }

        if (metric === "power" && isFinite(Number(v))) {
            v = Number(Number(v).toFixed(0));
        }

        if (metric === "voltage" && isFinite(Number(v))) {
            v = Number(Number(v).toFixed(1));
        }

        return {
            [phase]: {
                [metric]: v
            }
        };
    }

    // generic deye_* entity support:
    // number.deye_export_surplus_power -> export_surplus_power
    const genericDeyeMatch = key.match(/^deye_(.+)$/i);
    if (genericDeyeMatch) {
        return {
            [genericDeyeMatch[1].toLowerCase()]: value
        };
    }

    // fallback for anything else
    return { [key]: value };
}

/**
 * Starts the one-shot batch timer
 */
function startTimer() {
    context.set(timerKey, true);

    setTimeout(() => {
        const data = context.get(bufferKey) || {};

        const keys = Object.keys(data);
        const normalKeys = [];
        const phaseKeys = [];

        keys.forEach(k => {
            if (/^l[123]$/i.test(k)) {
                phaseKeys.push(k);
            } else {
                normalKeys.push(k);
            }
        });

        normalKeys.sort();
        phaseKeys.sort();

        const sortedPayload = {};

        [...normalKeys, ...phaseKeys].forEach(k => {
            sortedPayload[k] = data[k];
        });

        context.set(bufferKey, {});
        context.set(timerKey, false);

        node.send({
            topic: groupName,
            payload: sortedPayload
        });

    }, waitTime);
}


// --------------------------------------------------
// INPUT TYPE 1: Home Assistant entity message
// --------------------------------------------------
if (msg.data && msg.data.entity_id) {
    const entity = msg.data;
    const entityId = entity.entity_id;

    if (entityFilter && !entityFilter.test(entityId)) {
        return null;
    }

    const value = normalizeValue(entity.state);
    const structured = mapEntityToStructuredObject(entityId, value);

    if (structured) {
        mergeIntoBuffer(structured);
        context.set(bufferKey, buffer);

        if (!timerRunning) {
            startTimer();
        }
    }

    return null;
}


// --------------------------------------------------
// INPUT TYPE 2: Prebuilt object payload
// --------------------------------------------------
if (msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload)) {
    const normalized = normalizeObject(msg.payload);

    if (typeof msg.topic === "string" && msg.topic.trim() !== "") {
        mergeIntoBuffer({
            [msg.topic]: normalized
        });
    } else {
        mergeIntoBuffer(normalized);
    }

    context.set(bufferKey, buffer);

    if (!timerRunning) {
        startTimer();
    }

    return null;
}

return null;