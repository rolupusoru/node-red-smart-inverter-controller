// Node-RED function node: Inverter Sensor Collector
// Node id: 1a8e04fe6609d0e6
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/*********************** CONFIG ************************/

const groupName = "inverter";
const waitTime = 2000;   // collection window in ms

// Optional filter
const entityFilter = null;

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

// Convert numeric strings to numbers
let value = entity.state;
if (typeof value === "string" && value !== "" && !isNaN(value)) {
    value = Number(value);
}

const now = Date.now();

// Context keys
const bufferKey = `${groupName}_buffer`;
const timerKey = `${groupName}_timer_running`;
const historyKey = `${groupName}_l1_power_history`;

// Load current batch buffer
let buffer = context.get(bufferKey) || {};
let timerRunning = context.get(timerKey) || false;

// -----------------------------------------------------
// Build structured load.l1 object for deye_load_l1_power
// -----------------------------------------------------
if (entityId === "sensor.deye_load_l1_power") {
    let history = context.get(historyKey) || [];

    // Store sample
    history.push({
        ts: now,
        value: value
    });

    // Keep only last 5 minutes
    const window5m = 5 * 60 * 1000;
    const minTs5m = now - window5m;
    history = history.filter(entry => entry.ts >= minTs5m);
    context.set(historyKey, history);

    // 1-minute window
    const window1m = 60 * 1000;
    const minTs1m = now - window1m;

    const samples1m = history.filter(entry => entry.ts >= minTs1m);
    const samples5m = history;

    const avg1m = samples1m.length
        ? samples1m.reduce((sum, entry) => sum + Number(entry.value || 0), 0) / samples1m.length
        : Number(value || 0);

    const avg5m = samples5m.length
        ? samples5m.reduce((sum, entry) => sum + Number(entry.value || 0), 0) / samples5m.length
        : Number(value || 0);

    buffer.l1 = {
        power: Number(value || 0),
        avg_1m_power: Number(avg1m.toFixed(2)),
        avg_5m_power: Number(avg5m.toFixed(2))
    };
} else {
    // Fallback for any future load-related entities
    const key = entityId.replace(/^[^.]+\./, "");
    buffer[key] = value;
}

context.set(bufferKey, buffer);

// Start collection timer only once
if (!timerRunning) {
    context.set(timerKey, true);

    setTimeout(() => {
        let data = context.get(bufferKey) || {};

        // Put l1 first, then sort the remaining keys alphabetically
        const sortedPayload = {};

        if (data.hasOwnProperty("l1")) {
            sortedPayload.l1 = data.l1;
        }

        Object.keys(data)
            .filter(k => k !== "l1")
            .sort()
            .forEach(k => {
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