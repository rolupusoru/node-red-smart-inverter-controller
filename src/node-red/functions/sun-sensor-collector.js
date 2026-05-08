// Node-RED function node: Sun Sensor Collector
// Node id: 5eab9f762986414e
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/*********************** CONFIG ************************/

const groupName = "sun";     // change to: "pv", "battery", "load", etc.
const waitTime = 2000;        // collection window in ms

// Optional filter:
// - leave as null to accept everything arriving into this function
// - or use a regex to keep only a specific group
// Example for grid: /(^|\.)(deye_grid|.*grid.*)$/i
// Example for pv: /(^|\.)(deye_pv|.*pv.*)$/i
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

// Keep original entity name without domain prefix
// sensor.deye_grid_l1_voltage -> deye_grid_l1_voltage
// binary_sensor.deye_grid     -> deye_grid
const key = entityId.replace(/^[^.]+\./, "");

// Convert numeric strings to numbers, keep text like on/off as-is
let value = entity.state;
if (typeof value === "string" && value !== "" && !isNaN(value)) {
    value = Number(value);
}

// Context keys per group, so the same logic scales cleanly
const bufferKey = `${groupName}_buffer`;
const timerKey = `${groupName}_timer_running`;

// Load current group buffer
let buffer = context.get(bufferKey) || {};
let timerRunning = context.get(timerKey) || false;

// Store/update latest value for this batch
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