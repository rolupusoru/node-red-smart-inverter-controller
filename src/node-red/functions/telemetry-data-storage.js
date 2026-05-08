// Node-RED function node: Telemetry Data Storage
// Node id: 11cd09fe8a9e1c76
// Outputs: 3
// Extracted from flows/flows.json. Edit here, then re-sync into the flow before import.

/******************************************************************************
 * NRDB1 Daily Binary Logger
 * ----------------------------------------------------------------------------
 * Function Version: v0.2.0
 * Contract Version: v2.2
 *
 * Purpose:
 * Stores dynamic payload telemetry into compact binary files and generates
 * descriptor files that allow deterministic reconstruction of the data.
 *
 * Binary Format:
 *   NRDB1
 *
 * Descriptor Contract:
 *   v2.2 (LLM-decodable, self-describing)
 *
 * Features:
 * - Daily binary file rotation
 * - Self-describing descriptor generation
 * - Dynamic field discovery
 * - Enum string tables
 * - Absolute timestamp encoding (restart-safe)
 * - Version-aware Smart Export Control analysis
 * - Automatic cleanup of old files
 * - LLM-friendly decode contract
 *
 * Timestamp Model:
 *   TS = absolute Unix epoch seconds
 *   Absolute time derived directly from stream timestamps
 *   Payload timestamps are diagnostic only
 *
 * Timezone:
 *   Recorder timezone defined by RECORDER_TZ constant
 *   Used for file day rollover and descriptor metadata
 *
 * Outputs:
 *   Output 1 -> append to daily .bin file
 *   Output 2 -> overwrite daily .desc.json file
 *   Output 3 -> cleanup command for files older than retention window
 *
 * Notes:
 *   Descriptor contract must remain backward compatible once files exist.
 *   RECORDER_TZ must match the timezone used for file day rotation.
 *
 ******************************************************************************/

const RECORDER_TZ = "Europe/Bucharest";
const ROOT_DIR = "/homeassistant/www/nrdb";
const FORMAT = "NRDB1";
const FORMAT_VERSION = 1;
const RETAIN_DAYS = 10;
const CONTRACT_VERSION = "2.2";

// ---------- helpers ----------
function sanitizeTopic(s) {
    return String(s || "default")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "default";
}

function isIsoDateString(v) {
    return typeof v === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v) &&
        !isNaN(Date.parse(v));
}

function pad2(n) {
    return String(n).padStart(2, "0");
}

function flatten(obj, prefix = "", out = {}) {
    if (obj === null || obj === undefined) return out;

    if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) {
            const key = prefix ? `${prefix}[${i}]` : `[${i}]`;
            const val = obj[i];
            if (val && typeof val === "object") flatten(val, key, out);
            else out[key] = val;
        }
        return out;
    }

    if (typeof obj === "object") {
        for (const [k, v] of Object.entries(obj)) {
            const key = prefix ? `${prefix}.${k}` : k;
            if (v && typeof v === "object") flatten(v, key, out);
            else out[key] = v;
        }
        return out;
    }

    out[prefix || "value"] = obj;
    return out;
}

function valuesEqual(a, b) {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return a === b;
}

function shellEscapeSingleQuotes(str) {
    return String(str).replace(/'/g, `'\\''`);
}

function getByPath(obj, path) {
    if (!obj || !path) return undefined;
    const parts = path.split(".");
    let cur = obj;
    for (const p of parts) {
        if (cur == null || !Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
        cur = cur[p];
    }
    return cur;
}

function formatPartsInTz(dateObj, timeZone) {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone,
        hour12: false,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
    }).formatToParts(dateObj).reduce((acc, p) => {
        if (p.type !== "literal") acc[p.type] = p.value;
        return acc;
    }, {});
}

function dayFromDateInTz(dateObj, timeZone) {
    const p = formatPartsInTz(dateObj, timeZone);
    return `${p.year}-${p.month}-${p.day}`;
}

function getUtcOffsetForDate(dateObj, timeZone) {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hour12: false,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
    }).formatToParts(dateObj).reduce((acc, p) => {
        if (p.type !== "literal") acc[p.type] = p.value;
        return acc;
    }, {});

    const localAsUTC = Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        Number(parts.hour),
        Number(parts.minute),
        Number(parts.second)
    );

    const diffMin = Math.round((localAsUTC - dateObj.getTime()) / 60000);
    const sign = diffMin >= 0 ? "+" : "-";
    const abs = Math.abs(diffMin);
    const hh = String(Math.floor(abs / 60)).padStart(2, "0");
    const mm = String(abs % 60).padStart(2, "0");
    return `${sign}${hh}:${mm}`;
}

function inferNow(msg) {
    const candidates = [
        msg?.payload?.timestamps?.now,
        msg?.payload?.smart_export_control?.timestamps?.now
    ];

    for (const c of candidates) {
        if (typeof c !== "string") continue;

        if (/[Zz]$|[+-]\d{2}:\d{2}$/.test(c)) {
            const d = new Date(c);
            if (!isNaN(d)) return d;
        }

        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(c)) {
            const day = c.substring(0, 10);
            const offset = getUtcOffsetForDate(new Date(`${day}T00:00:00`), RECORDER_TZ);
            const d = new Date(`${c}${offset}`);
            if (!isNaN(d)) return d;
        }
    }

    return new Date();
}

// ---------- binary codecs ----------
function encVarUInt(num) {
    let n = Math.floor(Math.max(0, num));
    const bytes = [];
    while (n >= 0x80) {
        bytes.push((n & 0x7F) | 0x80);
        n = Math.floor(n / 128);
    }
    bytes.push(n);
    return Buffer.from(bytes);
}

function encZigZagInt(num) {
    const n = Math.trunc(num);
    const zz = n >= 0 ? (n * 2) : ((-n * 2) - 1);
    return encVarUInt(zz);
}

function encUtf8(str) {
    const b = Buffer.from(String(str), "utf8");
    return Buffer.concat([encVarUInt(b.length), b]);
}

function decimalScale(n) {
    const s = String(n);
    if (s.includes("e") || s.includes("E")) {
        const fixed = Number(n).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
        const idx = fixed.indexOf(".");
        return idx === -1 ? 0 : Math.min(6, fixed.length - idx - 1);
    }
    const idx = s.indexOf(".");
    return idx === -1 ? 0 : Math.min(6, s.length - idx - 1);
}

function encodeValue(fieldMeta, value) {
    // 0 null
    // 1 false
    // 2 true
    // 3 signed integer zigzag varint
    // 4 scaled number [scale u8][zigzag varint]
    // 5 epoch seconds varuint
    // 6 enum string id varuint
    // 7 raw utf8 string
    // 8 JSON utf8 fallback

    if (value === null || value === undefined) {
        return Buffer.from([0]);
    }

    if (typeof value === "boolean") {
        return Buffer.from([value ? 2 : 1]);
    }

    if (typeof value === "number" && Number.isFinite(value)) {
        if (Number.isInteger(value)) {
            return Buffer.concat([Buffer.from([3]), encZigZagInt(value)]);
        } else {
            const scale = decimalScale(value);
            const scaled = Math.round(value * Math.pow(10, scale));
            return Buffer.concat([Buffer.from([4, scale]), encZigZagInt(scaled)]);
        }
    }

    if (isIsoDateString(value)) {
        const epochSec = Math.floor(Date.parse(value) / 1000);
        return Buffer.concat([Buffer.from([5]), encVarUInt(epochSec)]);
    }

    if (typeof value === "string") {
        fieldMeta.strings = fieldMeta.strings || [];
        fieldMeta.stringToId = fieldMeta.stringToId || {};

        if (Object.prototype.hasOwnProperty.call(fieldMeta.stringToId, value)) {
            return Buffer.concat([Buffer.from([6]), encVarUInt(fieldMeta.stringToId[value])]);
        } else {
            const newId = fieldMeta.strings.length;
            fieldMeta.strings.push(value);
            fieldMeta.stringToId[value] = newId;
            fieldMeta._changed = true;
            return Buffer.concat([Buffer.from([7]), encUtf8(value)]);
        }
    }

    return Buffer.concat([Buffer.from([8]), encUtf8(JSON.stringify(value))]);
}

// ---------- descriptor contracts ----------
function makeDecoderContract(topic, day) {
    const recorderTz = RECORDER_TZ;
    const dayMidnightApprox = new Date(`${day}T00:00:00`);
    const utcOffset = getUtcOffsetForDate(dayMidnightApprox, recorderTz);

    return {
        id: "NRDB1",
        rev: CONTRACT_VERSION,
        mode: "strict",
        intent: ["DEC", "REB", "ANA"],
        g: { s: "REC*", r: "marker:byte(0xA1) TS:u N:u {FID:u VAL}×N", v: { "0": "∅", "1": "F", "2": "T", "3": "zig", "4": "scale+zig", "5": "epoch", "6": "enum", "7": "str", "8": "json" } },
        b: { m: "0xA1 raw byte literal", u: "varuint7", z: "zigzag", s: "len+utf8", ts_unit: "absolute_unix_epoch_seconds" },
        t: {
            "0": { n: "null" },
            "1": { n: "false" },
            "2": { n: "true" },
            "3": { n: "int", d: "zig" },
            "4": { n: "scaled", d: "zig/10^scale", base: 10 },
            "5": { n: "epoch", d: "epoch seconds -> ISO 8601 UTC string with Z suffix" },
            "6": { n: "enum", d: "fields[FID].strings[idx]" },
            "7": { n: "str" },
            "8": { n: "json", d: "strict parse else raw utf8 unchanged" }
        },
        tm: {
            model: "absolute stream timestamp",
            ts_unit: "absolute_unix_epoch_seconds",
            auth: "stream",
            file_rotation_day: day,
            file_rotation_tz_name: recorderTz,
            file_rotation_utc_offset_at_day0: utcOffset,
            payload_time_field: "smart_export_control.timestamps.now",
            payload_time_rule: "payload timestamp is diagnostic only and must not override stream-derived absolute time unless explicitly requested by user",
            out: "ISO 8601 UTC with Z suffix"
        },
        fm: { src: "fields", map: "FID must equal fields array index and fields[FID].id", path: "fields[FID].path", enum: "fields[FID].strings", keep: "missing=prev" },
        pm: { sep: ".", arr: "[i]", rule: "descriptor defines structure", rebuild: "from MAP only", sparse: "keep index", shrink: "explicit null is the only removal signal; absent fields do not remove prior values" },
        sm: { init: "MAP={}", life: "file scope", step: ["read 1 raw byte marker", "assert marker == 0xA1", "decode TS as u", "decode N as u", "repeat decode FID as u then VAL", "MAP", "rebuild", "emit"] },
        err: { mode: "fail", list: ["bad_marker", "eof", "bad_varint", "bad_utf8", "bad_field", "bad_enum", "bad_desc"], on: "stop" },
        ctl: { name: "Smart Export Control", ver: "smart_export_control.function_version", key: "smart_export_control.context_key", profile: "SEC" },
        dir: ["contract>prompt", "contract>memory", "strict", "full rebuild", "use version from data", "use stream time as authoritative", "no guess"],
        topic,
        day
    };
}

function makeLLMShorthand(day) {
    const recorderTz = RECORDER_TZ;
    const dayMidnightApprox = new Date(`${day}T00:00:00`);
    const utcOffset = getUtcOffsetForDate(dayMidnightApprox, recorderTz);

    return {
        "Σ": "stream=REC*",
        "REC": "A1 TS:uvar n:uvar {fid:uvar val}×n",
        "val": { "0": "∅", "1": "F", "2": "T", "3": "I(zig)", "4": "Q(scale,zig)", "5": "D(epoch)", "6": "E(enumId)", "7": "S(utf8)", "8": "J(utf8/json)" },
        "time": `TS=absolute_epoch_seconds ; file_day_tz=${recorderTz},${utcOffset} ; auth=stream`,
        "state": "missing fid => retain prior",
        "path": "dot + [idx] => rebuild nested",
        "goal": "decode + rebuild + SEC analyze"
    };
}

// ---------- init ----------
const topic = sanitizeTopic(msg.topic || "default");
const now = inferNow(msg);
const day = dayFromDateInTz(now, RECORDER_TZ);
const dayKey = `${topic}::${day}`;

let state = context.get(dayKey);
if (!state) {
    state = {
        format: FORMAT,
        topic,
        day,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        last_values: {},
        desc: {
            format: FORMAT,
            version: FORMAT_VERSION,
            topic,
            day,
            created_at: now.toISOString(),
            updated_at: now.toISOString(),
            controller: {
                name: "Smart Export Control",
                version_source_field: "smart_export_control.function_version",
                context_key_source_field: "smart_export_control.context_key"
            },
            controller_version: null,
            controller_context_key: null,
            contract_version: CONTRACT_VERSION,
            files: {
                data: `${ROOT_DIR}/${topic}/${day}.bin`,
                descriptor: `${ROOT_DIR}/${topic}/${day}.desc.json`
            },
            fields: [],
            pathToId: {}
        }
    };
}

// ---------- retention tracking ----------
const retentionKey = `retention::${topic}`;
let retentionDays = context.get(retentionKey) || [];

if (!retentionDays.includes(day)) {
    retentionDays.push(day);
    retentionDays.sort();
}

let cleanupMsg = null;
if (retentionDays.length > RETAIN_DAYS) {
    const removeDays = retentionDays.slice(0, retentionDays.length - RETAIN_DAYS);
    retentionDays = retentionDays.slice(-RETAIN_DAYS);

    const rmTargets = [];
    for (const oldDay of removeDays) {
        rmTargets.push(`${ROOT_DIR}/${topic}/${oldDay}.bin`);
        rmTargets.push(`${ROOT_DIR}/${topic}/${oldDay}.desc.json`);
        context.set(`${topic}::${oldDay}`, undefined);
    }

    if (rmTargets.length > 0) {
        const quoted = rmTargets.map(p => `'${shellEscapeSingleQuotes(p)}'`).join(" ");
        cleanupMsg = {
            payload: `rm -f ${quoted}`,
            topic: topic,
            retention_removed_days: removeDays
        };
    }
}

context.set(retentionKey, retentionDays);

// ---------- flatten payload ----------
const flat = flatten(msg.payload || {});
const sortedPaths = Object.keys(flat).sort();

// ---------- descriptor metadata tracking ----------
let descChanged = false;
let metaChanged = false;

const controllerVersion = getByPath(msg.payload, "smart_export_control.function_version") || null;
const controllerContextKey = getByPath(msg.payload, "smart_export_control.context_key") || null;

if (state.desc.controller_version !== controllerVersion) {
    state.desc.controller_version = controllerVersion;
    metaChanged = true;
}

if (state.desc.controller_context_key !== controllerContextKey) {
    state.desc.controller_context_key = controllerContextKey;
    metaChanged = true;
}

if (state.desc.contract_version !== CONTRACT_VERSION) {
    state.desc.contract_version = CONTRACT_VERSION;
    metaChanged = true;
}

// register new fields
for (const path of sortedPaths) {
    if (!Object.prototype.hasOwnProperty.call(state.desc.pathToId, path)) {
        const id = state.desc.fields.length;
        const meta = { id, path, strings: [] };
        state.desc.pathToId[path] = id;
        state.desc.fields.push(meta);
        descChanged = true;
    }
}

// ---------- absolute stream timestamp ----------
const tsEpochSec = Math.floor(now.getTime() / 1000);

// ---------- changed fields ----------
const changed = [];

for (const path of sortedPaths) {
    const val = flat[path];
    const prev = state.last_values[path];

    if (!valuesEqual(val, prev)) {
        const fieldId = state.desc.pathToId[path];
        const meta = state.desc.fields[fieldId];
        const encoded = encodeValue(meta, val);

        if (meta._changed) {
            delete meta._changed;
            descChanged = true;
        }

        changed.push({ fieldId, encoded });
        state.last_values[path] = val;
    }
}

// ---------- no payload change ----------
if (changed.length === 0) {
    state.updated_at = now.toISOString();
    state.desc.updated_at = now.toISOString();
    context.set(dayKey, state);

    let descMsgNoData = null;
    if (metaChanged) {
        const cleanFields = state.desc.fields.map(f => ({
            id: f.id,
            path: f.path,
            strings: Array.isArray(f.strings) ? f.strings : []
        }));

        const descOut = {
            _decoder_contract_v2: makeDecoderContract(topic, day),
            _llm_shorthand: makeLLMShorthand(day),
            format: state.desc.format,
            version: state.desc.version,
            topic: state.desc.topic,
            day: state.desc.day,
            created_at: state.desc.created_at,
            updated_at: state.desc.updated_at,
            controller: {
                name: "Smart Export Control",
                version_source_field: "smart_export_control.function_version",
                context_key_source_field: "smart_export_control.context_key",
                detected_function_version: state.desc.controller_version || null,
                detected_context_key: state.desc.controller_context_key || null,
                contract_version: state.desc.contract_version || CONTRACT_VERSION
            },
            files: state.desc.files,
            fields: cleanFields
        };

        descMsgNoData = {
            filename: `${ROOT_DIR}/${topic}/${day}.desc.json`,
            payload: JSON.stringify(descOut)
        };
    }

    node.status({
        fill: metaChanged ? "yellow" : "blue",
        shape: "ring",
        text: `${day} | no data changes | meta:${metaChanged ? "yes" : "no"} | keep ${retentionDays.length}/${RETAIN_DAYS}`
    });

    return [null, descMsgNoData, cleanupMsg];
}

// ---------- build binary record ----------
// record layout:
// [0xA1]
// [tsEpochSec varuint]
// [changedCount varuint]
// repeated:
//   [fieldId varuint]
//   [encoded value bytes]

const chunks = [];
chunks.push(Buffer.from([0xA1]));
chunks.push(encVarUInt(tsEpochSec));
chunks.push(encVarUInt(changed.length));

changed.sort((a, b) => a.fieldId - b.fieldId);

for (const item of changed) {
    chunks.push(encVarUInt(item.fieldId));
    chunks.push(item.encoded);
}

const record = Buffer.concat(chunks);

// ---------- update state ----------
state.updated_at = now.toISOString();
state.desc.updated_at = now.toISOString();

// ---------- outputs ----------
const dataFilename = `${ROOT_DIR}/${topic}/${day}.bin`;
const descFilename = `${ROOT_DIR}/${topic}/${day}.desc.json`;

const dataMsg = {
    filename: dataFilename,
    payload: record
};

let descMsg = null;
if (descChanged || metaChanged) {
    const cleanFields = state.desc.fields.map(f => ({
        id: f.id,
        path: f.path,
        strings: Array.isArray(f.strings) ? f.strings : []
    }));

    const descOut = {
        _decoder_contract_v2: makeDecoderContract(topic, day),
        _llm_shorthand: makeLLMShorthand(day),
        format: state.desc.format,
        version: state.desc.version,
        topic: state.desc.topic,
        day: state.desc.day,
        created_at: state.desc.created_at,
        updated_at: state.desc.updated_at,
        controller: {
            name: "Smart Export Control",
            version_source_field: "smart_export_control.function_version",
            context_key_source_field: "smart_export_control.context_key",
            detected_function_version: state.desc.controller_version || null,
            detected_context_key: state.desc.controller_context_key || null,
            contract_version: state.desc.contract_version || CONTRACT_VERSION
        },
        files: state.desc.files,
        fields: cleanFields
    };

    descMsg = {
        filename: descFilename,
        payload: JSON.stringify(descOut)
    };
}

// ---------- persist ----------
context.set(dayKey, state);

node.status({
    fill: "green",
    shape: "dot",
    text: `${day} | ${changed.length} fields | ${record.length} B | desc:${(descChanged || metaChanged) ? "yes" : "no"} | keep ${retentionDays.length}/${RETAIN_DAYS}`
});

return [dataMsg, descMsg, cleanupMsg];