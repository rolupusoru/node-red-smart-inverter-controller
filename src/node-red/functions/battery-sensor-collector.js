// Node-RED function node: Battery Sensor Collector
// Node id: 88442d163bf4fd4c
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/*********************** CONFIG ************************/

const groupName = "battery";
const waitTime = 2000;              // collection window in ms
const entityFilter = null;

// Rolling average config
const sampleIntervalSeconds = 5;    // poll-state interval
const avg1mSamples = Math.max(1, Math.round(60 / sampleIntervalSeconds));

/********************************************************/

const entity = msg.data;

if (!entity || !entity.entity_id) {
    node.error("Missing msg.data.entity_id", msg);
    return null;
}

const entityId = entity.entity_id;

// Optional filtering
if (entityFilter && !entityFilter.test(entityId)) {
    return null;
}

// Keep original entity name without domain prefix
const key = entityId.replace(/^[^.]+\./, "");

// Convert numeric strings to numbers, keep text like on/off as-is
let value = entity.state;
if (typeof value === "string" && value !== "" && !isNaN(value)) {
    value = Number(value);
}

// Context keys per group
const bufferKey = `${groupName}_buffer`;
const timerKey = `${groupName}_timer_running`;

// Rolling history keys
const currentHistoryKey = `${groupName}_deye_battery_current_history_1m`;
const powerHistoryKey   = `${groupName}_deye_battery_power_history_1m`;

// Load current group buffer
let buffer = context.get(bufferKey) || {};
let timerRunning = context.get(timerKey) || false;

/*********************** ROLLING AVERAGES ************************/

function updateRollingAverage(historyKey, newValue, maxSamples) {
    if (typeof newValue !== "number" || isNaN(newValue)) {
        return null;
    }

    let history = context.get(historyKey) || [];
    history.push(newValue);

    if (history.length > maxSamples) {
        history = history.slice(-maxSamples);
    }

    context.set(historyKey, history);

    const avg = history.reduce((sum, v) => sum + v, 0) / history.length;
    return Number(avg.toFixed(1));
}

// Update current 1m rolling average
if (key === "deye_battery_current" && typeof value === "number") {
    const avg1m = updateRollingAverage(currentHistoryKey, value, avg1mSamples);
    if (avg1m !== null) {
        buffer["deye_battery_current_avg_1m"] = avg1m;
    }
}

// Update power 1m rolling average
if (key === "deye_battery_power" && typeof value === "number") {
    const avg1m = updateRollingAverage(powerHistoryKey, value, avg1mSamples);
    if (avg1m !== null) {
        buffer["deye_battery_power_avg_1m"] = avg1m;
    }
}

/****************************************************************/

// Store/update latest instantaneous value for this batch
buffer[key] = value;
context.set(bufferKey, buffer);

// Start collection timer only once, on first message of the batch
if (!timerRunning) {
    context.set(timerKey, true);

    setTimeout(() => {
        let data = context.get(bufferKey) || {};

        // Sort keys alphabetically
        const sortedPayload = {};
        Object.keys(data).sort().forEach(k => {
            sortedPayload[k] = data[k];
        });

        // Clear batch state
        context.set(bufferKey, {});
        context.set(timerKey, false);

        node.send({
            topic: groupName,
            payload: sortedPayload
        });
    }, waitTime);
}

return null;