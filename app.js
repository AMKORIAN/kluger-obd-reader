/* Kluger OBD Reader: local-only standard OBD-II diagnostics client. */
"use strict";

const BLE_SERVICES = [
  "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
  "000018f0-0000-1000-8000-00805f9b34fb",
  "0000fff0-0000-1000-8000-00805f9b34fb",
  "0000ffe0-0000-1000-8000-00805f9b34fb"
];

const els = {
  status: document.getElementById("connectionStatus"),
  dot: document.getElementById("statusDot"),
  hint: document.getElementById("connectionHint"),
  connect: document.getElementById("connectButton"),
  scan: document.getElementById("scanButton"),
  clearCodes: document.getElementById("clearCodesButton"),
  live: document.getElementById("liveGrid"),
  summary: document.getElementById("liveSummary"),
  codes: document.getElementById("codesList"),
  vehicle: document.getElementById("vehicleInfo"),
  monitors: document.getElementById("monitorInfo")
};

let device = null;
let tx = null;
let rx = null;
let rxBytes = "";
let pending = null;
let actionBusy = false;
let connectionBusy = false;
let adapterReady = false;
let commandQueue = Promise.resolve();
const results = new Map();

const PID_NAMES = {
  0x01: ["Monitor status since DTC clear", "status"],
  0x03: ["Fuel system status", "status"],
  0x04: ["Calculated engine load", "%", a => a * 100 / 255],
  0x05: ["Engine coolant temperature", "°C", a => a - 40],
  0x06: ["Short fuel trim bank 1", "%", a => (a - 128) * 100 / 128],
  0x07: ["Long fuel trim bank 1", "%", a => (a - 128) * 100 / 128],
  0x08: ["Short fuel trim bank 2", "%", a => (a - 128) * 100 / 128],
  0x09: ["Long fuel trim bank 2", "%", a => (a - 128) * 100 / 128],
  0x0a: ["Fuel pressure", "kPa", a => a * 3],
  0x0b: ["Intake manifold pressure", "kPa", a => a],
  0x0c: ["Engine speed", "rpm", (a, b) => (a * 256 + b) / 4],
  0x0d: ["Vehicle speed", "km/h", a => a],
  0x0e: ["Timing advance", "°", a => a / 2 - 64],
  0x0f: ["Intake air temperature", "°C", a => a - 40],
  0x10: ["Air flow rate", "g/s", (a, b) => (a * 256 + b) / 100],
  0x11: ["Throttle position", "%", a => a * 100 / 255],
  0x1f: ["Engine run time", "s", (a, b) => a * 256 + b],
  0x21: ["Distance with MIL on", "km", (a, b) => a * 256 + b],
  0x2f: ["Fuel level", "%", a => a * 100 / 255],
  0x33: ["Barometric pressure", "kPa", a => a],
  0x42: ["Control module voltage", "V", (a, b) => (a * 256 + b) / 1000],
  0x46: ["Ambient air temperature", "°C", a => a - 40],
  0x49: ["Accelerator pedal position D", "%", a => a * 100 / 255],
  0x4a: ["Accelerator pedal position E", "%", a => a * 100 / 255],
  0x5c: ["Engine oil temperature", "°C", a => a - 40]
};

function setStatus(title, hint, connected) {
  els.status.textContent = title;
  els.hint.textContent = hint;
  els.dot.className = "dot" + (connected ? " good" : "");
  const physicalConnection = !!(device && device.gatt && device.gatt.connected);
  const ready = physicalConnection && !!tx && !!rx && adapterReady;
  els.connect.textContent = physicalConnection ? "Disconnect" : "Connect to OBD adapter";
  els.connect.disabled = connectionBusy;
  els.scan.disabled = !ready || actionBusy;
  document.getElementById("readCodesButton").disabled = !ready || actionBusy;
  els.clearCodes.disabled = !ready || actionBusy;
  document.getElementById("readVehicleButton").disabled = !ready || actionBusy;
  document.getElementById("readTestsButton").disabled = !ready || actionBusy;
}

function showMessage(target, message) {
  target.className = "list empty-state";
  target.textContent = message;
}

function appendText(target, rows) {
  target.className = "list";
  target.replaceChildren();
  for (const [left, right] of rows) {
    const row = document.createElement("div");
    row.className = "row";
    const strong = document.createElement("strong");
    strong.textContent = left;
    const span = document.createElement("span");
    span.textContent = right;
    row.append(strong, span);
    target.append(row);
  }
}

function appendChunk(data) {
  rxBytes += new TextDecoder().decode(data);
  if (!rxBytes.includes(">")) return;
  const finished = rxBytes;
  rxBytes = "";
  const transaction = pending;
  if (transaction) {
    pending = null;
    clearTimeout(transaction.timer);
    transaction.resolve(finished);
  }
}

async function connectAdapter() {
  if (connectionBusy) return;
  connectionBusy = true;
  adapterReady = false;
  if (!("bluetooth" in navigator)) {
    setStatus("Bluetooth browser needed", "Open this page in Bluefy on iPhone, then try again.", false);
    connectionBusy = false;
    setStatus(els.status.textContent, els.hint.textContent, false);
    return;
  }
  try {
    setStatus("Searching…", "Choose IOS-Vlink in the Bluetooth picker.", false);
    device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: BLE_SERVICES
    });
    device.addEventListener("gattserverdisconnected", onDisconnected);
    const server = await device.gatt.connect();
    const services = await server.getPrimaryServices();
    const candidates = [];
    for (const service of services) {
      const chars = await service.getCharacteristics();
      const writers = chars.filter(c => c.properties.write || c.properties.writeWithoutResponse);
      const readers = chars.filter(c => c.properties.notify || c.properties.indicate);
      for (const w of writers) for (const r of readers) candidates.push({ service, w, r });
    }
    if (!candidates.length) throw new Error("No BLE serial read/write characteristics were found.");
    const preferred = candidates.find(c =>
      c.service.uuid === BLE_SERVICES[0] ||
      c.service.uuid.endsWith("18f0-0000-1000-8000-00805f9b34fb") ||
      c.service.uuid.endsWith("fff0-0000-1000-8000-00805f9b34fb") ||
      c.service.uuid.endsWith("ffe0-0000-1000-8000-00805f9b34fb")
    ) || candidates[0];
    tx = preferred.w;
    rx = preferred.r;
    rx.addEventListener("characteristicvaluechanged", e => {
      if (e.target.value) appendChunk(e.target.value);
    });
    await rx.startNotifications();
    setStatus("Connected", "Setting up the OBD link…", true);
    await initializeElm();
  } catch (error) {
    disconnectAdapter();
    setStatus("Could not connect", error.message || "Try again with the ignition on.", false);
  } finally {
    connectionBusy = false;
    setStatus(els.status.textContent, els.hint.textContent, !!(device && device.gatt && device.gatt.connected));
  }
}

function onDisconnected() {
  adapterReady = false;
  tx = null;
  rx = null;
  device = null;
  rxBytes = "";
  const transaction = pending;
  pending = null;
  if (transaction) {
    clearTimeout(transaction.timer);
    transaction.reject(new Error("Bluetooth connection lost."));
  }
  setStatus("Disconnected", "Reconnect when the ignition is on.", false);
}

function disconnectAdapter() {
  const oldDevice = device;
  adapterReady = false;
  tx = null;
  rx = null;
  device = null;
  rxBytes = "";
  const transaction = pending;
  pending = null;
  if (transaction) {
    clearTimeout(transaction.timer);
    transaction.reject(new Error("Bluetooth connection closed."));
  }
  if (oldDevice && oldDevice.gatt && oldDevice.gatt.connected) oldDevice.gatt.disconnect();
  setStatus("Disconnected", "Reconnect when the ignition is on.", false);
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function command(text, timeoutMs) {
  const result = commandQueue.then(() => commandNow(text, timeoutMs), () => commandNow(text, timeoutMs));
  commandQueue = result.catch(() => undefined);
  return result;
}

async function commandNow(text, timeoutMs) {
  if (!tx || !rx) throw new Error("Adapter is disconnected.");
  if (pending) throw new Error("The adapter is still answering the previous request.");
  rxBytes = "";
  let transaction;
  const response = new Promise((resolve, reject) => {
    transaction = { resolve, reject, timer: null };
    transaction.timer = setTimeout(() => {
      if (pending === transaction) {
        pending = null;
        const partial = rxBytes;
        rxBytes = "";
        adapterReady = false;
        tx = null;
        rx = null;
        const oldDevice = device;
        device = null;
        setStatus("Adapter timed out", "The OBD adapter did not finish its response. Reconnect before trying again.", false);
        if (oldDevice && oldDevice.gatt && oldDevice.gatt.connected) oldDevice.gatt.disconnect();
        reject(new Error("Adapter response timed out" + (partial ? " before its prompt" : " with no response")));
      }
    }, timeoutMs || 2200);
    pending = transaction;
  });
  try {
    const bytes = new TextEncoder().encode(text + "\r");
    if (tx.properties.writeWithoutResponse && tx.writeValueWithoutResponse) {
      await tx.writeValueWithoutResponse(bytes);
    } else {
      await tx.writeValue(bytes);
    }
  } catch (error) {
    if (pending === transaction) pending = null;
    clearTimeout(transaction.timer);
    rxBytes = "";
    throw new Error("Could not write OBD command: " + error.message);
  }
  return (await response).replace(/[>]/g, "").trim();
}

async function initializeElm() {
  try {
    await command("ATZ", 3500);
    for (const setup of ["ATE0", "ATL0", "ATS0", "ATH0", "ATSP0"]) {
      await command(setup, 1600);
      await delay(120);
    }
    adapterReady = true;
    setStatus("Connected to " + (device.name || "Vgate adapter"), "Ready to read standard OBD-II data.", true);
  } catch (error) {
    adapterReady = false;
    setStatus("Adapter connected", "ELM setup did not finish: " + error.message, true);
  }
}

function responseData(response, mode, pid) {
  const marker = mode + (pid == null ? "" : pid.toString(16).padStart(2, "0").toUpperCase());
  const lines = response.toUpperCase().split(/[\r\n]+/).map(line => line.replace(/[ \t]/g, "").trim()).filter(Boolean);
  const frames = lines.filter(line => /^[0-9A-F]+$/.test(line) && line.startsWith(marker));
  if (!frames.length) return null;
  const payload = frames.map(line => line.slice(marker.length)).join("");
  if (payload.length % 2) return null;
  return payload.match(/[0-9A-F]{2}/g)?.map(v => parseInt(v, 16)) || [];
}

function supportedPids(data) {
  if (!data || data.length < 4) return [];
  const bitmap = data.slice(0, 4);
  const pids = [];
  for (let bit = 0; bit < 32; bit++) {
    const byte = bitmap[Math.floor(bit / 8)];
    if (byte & (1 << (7 - (bit % 8)))) pids.push(bit + 1);
  }
  return pids;
}

function formatPid(pid, bytes) {
  const def = PID_NAMES[pid];
  const hex = bytes.map(b => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
  if (!def) return { name: "PID 01 " + pid.toString(16).padStart(2, "0").toUpperCase(), value: "Raw: " + hex, raw: hex };
  const [name, unit, decode] = def;
  if (!decode) return { name, value: hex, raw: hex };
  const numeric = decode(bytes[0] || 0, bytes[1] || 0);
  const shown = Number.isInteger(numeric) ? numeric.toString() : numeric.toFixed(1);
  return { name, value: shown + (unit === "status" ? "" : " " + unit), raw: hex };
}

async function readSupportedPidList() {
  const all = new Set();
  for (const base of [0x00, 0x20, 0x40, 0x60, 0x80, 0xa0, 0xc0, 0xe0]) {
    const r = await command("01" + base.toString(16).padStart(2, "0"), 2500);
    const data = responseData(r, "41", base);
    const group = supportedPids(data);
    for (const p of group) if (p !== 0x20) all.add(base + p);
    if (!group.includes(0x20)) break;
  }
  return [...all].filter(p => p > 0 && p < 0xe1).sort((a, b) => a - b);
}

async function scanLiveData() {
  if (actionBusy || !adapterReady) return;
  actionBusy = true;
  results.clear();
  els.live.className = "grid empty-state";
  els.live.textContent = "Discovering supported readings…";
  setStatus("Scanning live data…", "Reading the standard OBD-II PIDs advertised by the engine ECU.", true);
  els.scan.disabled = true;
  try {
    const pids = await readSupportedPidList();
    let completed = 0;
    for (const pid of pids) {
      if (!tx) break;
      const r = await command("01" + pid.toString(16).padStart(2, "0"), 1800);
      const bytes = responseData(r, "41", pid);
      if (bytes && bytes.length) {
        results.set(pid, formatPid(pid, bytes));
        drawLiveData();
      }
      completed++;
      els.summary.textContent = "Reading " + completed + " of " + pids.length + " supported standard PIDs…";
    }
    els.summary.textContent = "Read " + results.size + " of " + pids.length + " supported standard PIDs.";
    setStatus("Connected", "Live data is from standard OBD-II responses.", true);
    if (!results.size) showMessage(els.live, "No standard PIDs returned. Confirm the ignition is on and the adapter is connected.");
  } catch (error) {
    els.summary.textContent = error.message;
    setStatus("Scan stopped", error.message, true);
  } finally {
    actionBusy = false;
    setStatus(els.status.textContent, els.hint.textContent, !!tx);
  }
}

function drawLiveData() {
  els.live.className = "grid";
  els.live.replaceChildren();
  for (const item of results.values()) {
    const card = document.createElement("div");
    card.className = "reading";
    const label = document.createElement("div");
    label.className = "label"; label.textContent = item.name;
    const value = document.createElement("div");
    value.className = "value"; value.textContent = item.value;
    const raw = document.createElement("div");
    raw.className = "raw"; raw.textContent = item.raw;
    card.append(label, value, raw);
    els.live.append(card);
  }
}

function decodeDtc(a, b) {
  const letters = ["P", "C", "B", "U"];
  const letter = letters[(a & 0xc0) >> 6];
  const digit1 = (a & 0x30) >> 4;
  const digit2 = a & 0x0f;
  const digit3 = (b & 0xf0) >> 4;
  const digit4 = b & 0x0f;
  return letter + digit1 + digit2.toString(16).toUpperCase() + digit3.toString(16).toUpperCase() + digit4.toString(16).toUpperCase();
}

function extractDtcPairs(response, mode) {
  const data = responseData(response, mode, null);
  if (!data) return [];
  const codes = [];
  for (let i = 0; i + 1 < data.length; i += 2) {
    if (data[i] === 0 && data[i + 1] === 0) continue;
    codes.push(decodeDtc(data[i], data[i + 1]));
  }
  return codes;
}

async function readCodesNow() {
  if (!tx || !adapterReady) return;
  showMessage(els.codes, "Reading codes…");
  try {
    const groups = [["Stored", "03", "43"], ["Pending", "07", "47"], ["Permanent", "0A", "4A"]];
    const rows = [];
    for (const [label, request, responseMode] of groups) {
      const raw = await command(request, 3000);
      const codes = extractDtcPairs(raw, responseMode);
      if (codes.length) for (const code of codes) rows.push([label + " · " + code, ""]);
      else if (raw.toUpperCase().includes("NO DATA") || responseData(raw, responseMode, null)) rows.push([label, "No codes reported"]);
      else rows.push([label, "No valid ECU response"]);
    }
    appendText(els.codes, rows);
  } catch (error) { showMessage(els.codes, error.message); throw error; }
}

async function readCodes() {
  if (actionBusy || !adapterReady) return;
  actionBusy = true;
  setStatus("Reading fault codes…", "Requesting standard emissions codes from the engine ECU.", true);
  try { await readCodesNow(); }
  catch (error) { showMessage(els.codes, error.message); }
  finally {
    actionBusy = false;
    setStatus(els.status.textContent, els.hint.textContent, !!tx);
  }
}

async function clearCodes() {
  if (!tx || !adapterReady || actionBusy) return;
  actionBusy = true;
  setStatus("Checking vehicle state…", "Clear is blocked unless speed and engine RPM both report zero.", true);
  try {
    const stationaryCheck = await command("010D", 2500);
    const speedData = responseData(stationaryCheck, "41", 0x0d);
    if (!speedData || !speedData.length) {
      showMessage(els.codes, "Could not confirm the vehicle is stationary. No clear command was sent.");
      setStatus("Clear unavailable", "Could not confirm 0 km/h from the ECU.", true);
      return;
    }
    if (speedData[0] !== 0) {
      showMessage(els.codes, "Vehicle speed is " + speedData[0] + " km/h. Stop and park before clearing codes. No clear command was sent.");
      setStatus("Vehicle moving", "No clear command was sent.", true);
      return;
    }
    const rpmCheck = await command("010C", 2500);
    const rpmData = responseData(rpmCheck, "41", 0x0c);
    if (!rpmData || rpmData.length < 2) {
      showMessage(els.codes, "Could not confirm the engine is off. No clear command was sent.");
      setStatus("Clear unavailable", "Could not confirm 0 rpm from the ECU.", true);
      return;
    }
    const rpm = (rpmData[0] * 256 + rpmData[1]) / 4;
    if (rpm !== 0) {
      showMessage(els.codes, "Engine speed is " + rpm + " rpm. Turn the engine off before clearing codes. No clear command was sent.");
      setStatus("Engine running", "No clear command was sent.", true);
      return;
    }
    const confirmed = window.confirm(
      "Clear standard engine/emissions codes now?\n\n" +
      "This erases stored and pending codes, freeze-frame data and emissions monitor results. " +
      "Readiness monitors will return to Not Ready. Permanent codes can remain until the ECU confirms the fault is fixed.\n\n" +
      "Only continue while parked, with the ignition on and engine off."
    );
    if (!confirmed || !tx) {
      showMessage(els.codes, "Clear cancelled. No clear command was sent.");
      setStatus("Clear cancelled", "No clear command was sent.", true);
      return;
    }
    setStatus("Clearing emissions data…", "Sending the standard OBD-II clear request.", true);
    showMessage(els.codes, "Clearing standard emissions codes…");
    const reply = await command("04", 3500);
    if (responseData(reply, "44", null)) {
      showMessage(els.codes, "Clear request acknowledged. Reading codes again…");
      setStatus("Clear acknowledged", "Readiness monitors have reset; permanent codes may remain.", true);
      await readCodesNow();
    } else {
      showMessage(els.codes, "The ECU did not confirm the clear request. Response: " + (reply || "no response"));
      setStatus("No clear acknowledgement", "Check the adapter connection and read codes again.", true);
    }
  } catch (error) {
    showMessage(els.codes, "Clear request failed: " + error.message);
    setStatus("Clear failed", error.message, true);
  } finally {
    actionBusy = false;
    setStatus(els.status.textContent, els.hint.textContent, !!tx);
  }
}

function decodeAsciiHex(bytes) {
  return bytes.map(b => (b >= 32 && b <= 126) ? String.fromCharCode(b) : "").join("").trim();
}

async function readVehicle() {
  if (!tx || !adapterReady || actionBusy) return;
  actionBusy = true;
  showMessage(els.vehicle, "Reading vehicle information…");
  try {
    const rows = [];
    const requests = [["VIN", "0902", "4902"], ["Calibration IDs", "0904", "4904"], ["Calibration verification numbers", "0906", "4906"], ["ECU name", "090A", "490A"]];
    for (const [label, request, responseMode] of requests) {
      const raw = await command(request, 3000);
      const data = responseData(raw, responseMode, null);
      if (!data || !data.length) { rows.push([label, "Not reported"]); continue; }
      const text = decodeAsciiHex(data);
      rows.push([label, text || data.map(b => b.toString(16).padStart(2, "0").toUpperCase()).join(" ")]);
    }
    appendText(els.vehicle, rows);
  } catch (error) { showMessage(els.vehicle, error.message); }
  finally { actionBusy = false; setStatus(els.status.textContent, els.hint.textContent, !!tx); }
}

async function readTests() {
  if (!tx || !adapterReady || actionBusy) return;
  actionBusy = true;
  showMessage(els.monitors, "Reading readiness and monitor data…");
  try {
    const rows = [];
    for (const [label, request, mode, pid] of [["Readiness status", "0101", "41", 0x01], ["Supported Mode 06 test IDs", "0600", "46", 0x00]]) {
      const raw = await command(request, 3500);
      const data = responseData(raw, mode, pid);
      if (data && data.length) rows.push([label, data.map(b => b.toString(16).padStart(2, "0").toUpperCase()).join(" ")]);
      else rows.push([label, raw || "No response"]);
    }
    appendText(els.monitors, rows);
  } catch (error) { showMessage(els.monitors, error.message); }
  finally { actionBusy = false; setStatus(els.status.textContent, els.hint.textContent, !!tx); }
}

document.getElementById("connectButton").addEventListener("click", () => {
  if (device && device.gatt && device.gatt.connected) disconnectAdapter();
  else connectAdapter();
});
document.getElementById("scanButton").addEventListener("click", scanLiveData);
document.getElementById("readCodesButton").addEventListener("click", readCodes);
document.getElementById("clearCodesButton").addEventListener("click", clearCodes);
document.getElementById("readVehicleButton").addEventListener("click", readVehicle);
document.getElementById("readTestsButton").addEventListener("click", readTests);

for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t === tab));
    document.querySelectorAll(".panel").forEach(p => p.classList.toggle("hidden", p.id !== tab.dataset.panel));
  });
}

setStatus("Not connected", "Plug in your Vgate iCar Pro 2S and switch the ignition on.", false);

