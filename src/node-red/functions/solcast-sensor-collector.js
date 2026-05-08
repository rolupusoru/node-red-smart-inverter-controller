// Node-RED function node: Solcast Sensor Collector
// Node id: 79bade60f196f8c1
// Outputs: 1
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/*********************** CONFIG ************************/

const groupName = "solcast";     // change to: "pv", "battery", "load", etc.
const waitTime = 2000;           // collection window in ms

// Optional filter:
// - leave as null to accept everything arriving into this function
// - or use a regex to keep only a specific group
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
const key = entityId.replace(/^[^.]+\./, "");

// Context keys per group, so the same logic scales cleanly
const bufferKey = `${groupName}_buffer`;
const timerKey = `${groupName}_timer_running`;

// Load current group buffer
let buffer = context.get(bufferKey) || {};
let timerRunning = context.get(timerKey) || false;

// Entities that must be stored as structured forecast objects
const structuredForecastEntities = [
    "sensor.solcast_pv_forecast_forecast_today",
    "sensor.solcast_pv_forecast_forecast_tomorrow"
];

if (structuredForecastEntities.includes(entityId)) {
    const attrs = entity.attributes || {};

    buffer[key] = {
        estimate: typeof attrs.estimate === "number" ? attrs.estimate : Number(attrs.estimate) || 0,
        estimate10: typeof attrs.estimate10 === "number" ? attrs.estimate10 : Number(attrs.estimate10) || 0,
        estimate90: typeof attrs.estimate90 === "number" ? attrs.estimate90 : Number(attrs.estimate90) || 0,
        detailedForecast: Array.isArray(attrs.detailedForecast) ? attrs.detailedForecast : []
    };
} else {
    // Default behavior for all other entities: keep plain state value
    let value = entity.state;

    // Convert numeric strings to numbers, keep text like on/off as-is
    if (typeof value === "string" && value !== "" && !isNaN(value)) {
        value = Number(value);
    }

    buffer[key] = value;
}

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