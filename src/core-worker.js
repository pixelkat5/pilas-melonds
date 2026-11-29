// Runs the emulator core off the main thread. The page keeps the UI, input and drawing, so a slow
// frame in the core no longer blocks the page, and the worker runs a few frames ahead of the display
// to hide frame time spikes. Opt in with ?worker=1.
//
// Everything the page can do with the core goes through here: ROM loading, saves, save states,
// DS and DSi settings, SD/NAND images, BIOS/firmware files, CIA install, microphone, camera and Wi-Fi.
// The Wi-Fi sockets, camera capture and microphone capture stay on the page and talk to the core by message.
import { ImageStore } from "./image-store.js";

const mountRoot = "/pilas";
const saveRoot = `${mountRoot}/saves`;
const stateRoot = `${mountRoot}/states`;
const systemRoot = `${mountRoot}/system`;
const firmwarePath = `${systemRoot}/firmware.bin`;
const bios9Path = `${systemRoot}/bios9.bin`;
const bios7Path = `${systemRoot}/bios7.bin`;
const dsiFirmwarePath = `${systemRoot}/dsi-firmware.bin`;
const dsiBios9Path = `${systemRoot}/dsi-bios9i.bin`;
const dsiBios7Path = `${systemRoot}/dsi-bios7i.bin`;
const dsiNandPath = `${systemRoot}/dsi-nand.bin`;
const dsiSdPath = `${systemRoot}/dsi-sd.img`;
const dldiSdPath = `${systemRoot}/dldi-sd.img`;
const imagePaths = [dsiNandPath, dsiSdPath, dldiSdPath];

const frameBytes = 256 * 192 * 4 * 2;
const ndsFrameRate = 59.8261;
const frameIntervalMs = 1000 / ndsFrameRate;
const maxFramesPerStep = 4;
const maxCatchUpMs = frameIntervalMs * 6;
// Frames the display has not shown yet. This is how far ahead of the display the core may run,
// which is what hides a slow frame: the display keeps showing queued frames while it finishes.
const maxInFlight = 4;
const leadMs = frameIntervalMs * (maxInFlight - 1);
const savePollIntervalMs = 500;
const storageSyncStableMs = 1500;
const storageSyncMaxWaitMs = 30000;
const audioChunkFrames = 2048;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let Module = null;
let instance = 0;
let romLoaded = false;
let paused = true;
let active = true;
let loading = false;
let settings = {
  consoleMode: "nds", dspHle: true, directBoot: true,
  dsiSd: { enabled: true, size: 128, auto: false },
  dldi: { enabled: true, size: 128, auto: false },
};
// Test only: stretches every frame to imitate a slower CPU, 1 means off.
let slow = 1;
let audioPort = null;
let audioBufferPtr = 0;
let inFlight = 0;
let imageStore = null;
let savePath = "";
let saveDirty = false;
let firmwareDirty = false;
let syncInFlight = null;
let syncChain = Promise.resolve();
let syncPending = null;
let syncReason = "unknown";
let storageSignature = null;
let storageChangedAt = 0;
let storageDirtySince = 0;
let consoleMessages = 0;
let stateStem = "";
let wifiEnabled = false;
let lastCameraMask = 0;
const browserStateSlots = 6;

function post(message, transfer) {
  self.postMessage(message, transfer || []);
}

function reply(id, result) {
  const transfer = [];
  for (const value of Object.values(result)) {
    if (value instanceof Uint8Array) transfer.push(value.buffer);
  }
  post({ type: "result", id, ...result }, transfer);
}

function perfEvent(type, detail) {
  post({ type: "event", eventType: type, detail });
}

function spin(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Busy wait on purpose.
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cString(ptr) {
  if (!ptr) return "";
  const heap = Module.HEAPU8;
  let end = ptr;
  while (heap[end] !== 0) end++;
  return decoder.decode(heap.subarray(ptr, end));
}

function allocBytes(bytes) {
  if (!bytes || bytes.length === 0) return 0;
  const ptr = Module._malloc(bytes.length);
  Module.HEAPU8.set(bytes, ptr);
  return ptr;
}

function allocString(value) {
  return allocBytes(encoder.encode(`${value}\0`));
}

function freePtr(ptr) {
  if (ptr) Module._free(ptr);
}

function mkdir(path) {
  try {
    Module.FS.mkdir(path);
  } catch {
    // Already exists.
  }
}

function fileExists(path) {
  try {
    Module.FS.lookupPath(path);
    return true;
  } catch {
    return false;
  }
}

function readFile(path) {
  if (!fileExists(path)) return new Uint8Array();
  return Module.FS.readFile(path);
}

function fileSize(path) {
  if (!fileExists(path)) return 0;
  try {
    return Module.FS.stat(path).size || 0;
  } catch {
    return readFile(path).length;
  }
}

function lastError() {
  return cString(Module._pilas_last_error(instance));
}

function safeName(name) {
  return name.replace(/\.[^.]+$/, "").replace(/[^a-z0-9_-]+/gi, "_").slice(0, 48) || "game";
}

async function hashRom(bytes, name) {
  if (crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-1", bytes);
    return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 16);
  }

  let hash = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619);
  }
  return `${name.length.toString(16)}${(hash >>> 0).toString(16)}`;
}

function report(ok) {
  if (!ok) perfEvent("core-error", lastError());
  return ok;
}

function setBytesCall(fn, bytes) {
  const ptr = allocBytes(bytes);
  const ok = fn(ptr, bytes.length);
  freePtr(ptr);
  return report(ok);
}

function setBioses(call, bios9, bios7) {
  const p9 = allocBytes(bios9);
  const p7 = allocBytes(bios7);
  const ok = call(instance, p9, bios9.length, p7, bios7.length);
  freePtr(p9);
  freePtr(p7);
  return report(ok);
}

function applyStoredBioses() {
  const bios9 = readFile(bios9Path);
  const bios7 = readFile(bios7Path);
  if (bios9.length === 0x1000 && bios7.length === 0x4000) setBioses(Module._pilas_set_bioses, bios9, bios7);
}

function applyStoredDsiBioses() {
  const bios9 = readFile(dsiBios9Path);
  const bios7 = readFile(dsiBios7Path);
  if (bios9.length === 0x10000 && bios7.length === 0x10000) setBioses(Module._pilas_set_dsi_bioses, bios9, bios7);
}

function setFirmware(bytes) {
  return setBytesCall((ptr, len) => Module._pilas_set_firmware_image(instance, ptr, len), bytes);
}

function setDsiFirmware(bytes) {
  return setBytesCall((ptr, len) => Module._pilas_set_dsi_firmware_image(instance, ptr, len), bytes);
}

function setDsiNandPath(path) {
  const ptr = allocString(path);
  const ok = Module._pilas_set_dsi_nand_path(instance, ptr);
  freePtr(ptr);
  return report(ok);
}

function setSdCard(call, enabled, path, sizeMb) {
  const ptr = allocString(path);
  const ok = call(instance, enabled ? 1 : 0, ptr, sizeMb, 0);
  freePtr(ptr);
  return report(ok);
}

function applySettings() {
  if (!Module || !instance) return;
  Module._pilas_set_console_mode(instance, settings.consoleMode === "dsi" ? 1 : 0, settings.dspHle ? 1 : 0);
  Module._pilas_set_direct_boot(instance, settings.directBoot ? 1 : 0);
  const { dsiSd, dldi } = settings;
  setSdCard(Module._pilas_set_dsi_sd_card, dsiSd.enabled, dsiSdPath, dsiSd.auto ? 0 : dsiSd.size);
  setSdCard(Module._pilas_set_dldi_sd_card, dldi.enabled, dldiSdPath, dldi.auto ? 0 : dldi.size);
}

function postStorageSizes() {
  post({ type: "storageSizes", nand: fileSize(dsiNandPath), sd: fileSize(dsiSdPath), dldi: fileSize(dldiSdPath) });
}

// Storage

function rawSyncfs(populate) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    perfEvent("syncfs-start", populate ? "populate" : `persist (${syncReason})`);
    Module.FS.syncfs(populate, async (err) => {
      if (!err && !populate && imageStore?.active) {
        try {
          await imageStore.persist();
        } catch (error) {
          err = error;
        }
      }
      perfEvent("syncfs-end", `${Math.round(performance.now() - startedAt)}ms${err ? " error" : ""}`);
      if (err) reject(err);
      else resolve();
    });
  });
}

function syncfs(populate) {
  if (populate) return rawSyncfs(true);
  if (syncPending) return syncPending;

  const run = syncChain.then(() => {
    syncPending = null;
    return rawSyncfs(false);
  });
  syncPending = run;
  syncChain = run.catch(() => {});
  return run;
}

function skipImagesInIdbfs() {
  const idbfs = Module.IDBFS;
  const originalStore = idbfs.storeRemoteEntry;
  idbfs.storeRemoteEntry = (store, path, entry, callback) => {
    if (imageStore?.isTracked(path)) {
      callback();
      return;
    }
    originalStore(store, path, entry, callback);
  };
}

// Removes an image left in IDBFS by older versions, it would otherwise be reloaded on every start.
function deleteLegacyImage(path) {
  return new Promise((resolve) => {
    const open = indexedDB.open(mountRoot, Module.IDBFS.DB_VERSION);
    open.onerror = () => resolve(false);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction([Module.IDBFS.DB_STORE_NAME], "readwrite");
        tx.objectStore(Module.IDBFS.DB_STORE_NAME).delete(path);
        tx.oncomplete = () => {
          db.close();
          resolve(true);
        };
        tx.onerror = tx.onabort = () => {
          db.close();
          resolve(false);
        };
      } catch {
        db.close();
        resolve(false);
      }
    };
  });
}

async function restoreImages() {
  for (const path of imagePaths) {
    try {
      if (await imageStore.load(path)) {
        await deleteLegacyImage(path);
        continue;
      }

      if (imageStore.adopt(path) > 0) {
        post({ type: "status", text: "Moving disk image to new storage" });
        await imageStore.persist();
        await deleteLegacyImage(path);
      }
    } catch (error) {
      perfEvent("core-error", String(error));
    }
  }
}

async function syncStorageSnapshot() {
  if (!Module || syncInFlight) return;
  let release;
  syncInFlight = new Promise((resolve) => { release = resolve; });
  try {
    syncReason = `storageSnapshot ${storageSignature}`;
    await syncfs(false);
    postStorageSizes();
  } catch (error) {
    perfEvent("core-error", String(error));
  } finally {
    syncInFlight = null;
    release();
  }
}

function storageFileSignature() {
  let signature = "";
  for (const path of imagePaths) {
    try {
      const stat = Module.FS.stat(path);
      signature += `${stat.size}:${stat.mtime instanceof Date ? stat.mtime.getTime() : stat.mtime};`;
    } catch {
      signature += "-;";
    }
  }
  return signature;
}

// Only touches IndexedDB when the disk images changed and waits until writes settle.
function pollStorageChanges(now) {
  if (!Module || syncInFlight) return;

  const signature = storageFileSignature();
  if (storageSignature === null) {
    storageSignature = signature;
    storageChangedAt = now;
    return;
  }

  if (signature !== storageSignature) {
    storageSignature = signature;
    storageChangedAt = now;
    if (!storageDirtySince) storageDirtySince = now;
    return;
  }

  if (!storageDirtySince) return;
  if (now - storageChangedAt >= storageSyncStableMs || now - storageDirtySince >= storageSyncMaxWaitMs) {
    storageDirtySince = 0;
    syncStorageSnapshot();
  }
}

async function flushSaves(force = false) {
  if (!Module || !instance) return;
  while (syncInFlight) {
    if (!force) return;
    await syncInFlight;
  }
  if (!romLoaded) {
    if (force) await syncStorageSnapshot();
    return;
  }

  if (Module._pilas_take_nds_save_dirty(instance)) saveDirty = true;
  if (Module._pilas_take_firmware_dirty(instance)) firmwareDirty = true;
  if (!force && !saveDirty && !firmwareDirty) return;

  let release;
  syncInFlight = new Promise((resolve) => { release = resolve; });
  try {
    syncReason = `flushSaves save=${saveDirty} firmware=${firmwareDirty} force=${force}`;
    if (saveDirty && savePath) {
      const ptr = Module._pilas_get_nds_save_ptr(instance);
      const len = Module._pilas_get_nds_save_length(instance);
      if (ptr && len > 0) {
        Module.FS.writeFile(savePath, Uint8Array.from(Module.HEAPU8.subarray(ptr, ptr + len)));
        post({ type: "saveState", value: "sync" });
      }
      saveDirty = false;
    }

    if (firmwareDirty) {
      const ptr = Module._pilas_get_firmware_ptr(instance);
      const len = Module._pilas_get_firmware_length(instance);
      if (ptr && len > 0) {
        const target = settings.consoleMode === "dsi" && fileExists(dsiFirmwarePath) ? dsiFirmwarePath : firmwarePath;
        Module.FS.writeFile(target, Uint8Array.from(Module.HEAPU8.subarray(ptr, ptr + len)));
      }
      firmwareDirty = false;
    }

    await syncfs(false);
    postStorageSizes();
    post({ type: "saveState", value: "ok" });
  } catch (error) {
    post({ type: "saveState", value: "error" });
    perfEvent("core-error", String(error));
  } finally {
    syncInFlight = null;
    release();
  }
}

// Boot

async function init(message) {
  settings = message.settings || settings;
  slow = Math.max(1, Number(message.slow) || 1);

  const factory = (await import(new URL("../pilas-melonds-core.js", import.meta.url).href)).default;
  Module = await factory({
    locateFile: (path) => new URL(`../${path}`, import.meta.url).href,
    print: (text) => forwardConsole("log", text),
    printErr: (text) => forwardConsole("warn", text),
  });

  mkdir(mountRoot);
  Module.FS.mount(Module.IDBFS, {}, mountRoot);
  imageStore = new ImageStore(Module.FS, imagePaths);
  imageStore.log = (text) => perfEvent("image-chunks", text);
  const tracking = await imageStore.install();
  skipImagesInIdbfs();
  await syncfs(true);
  if (tracking) await restoreImages();
  mkdir(saveRoot);
  mkdir(stateRoot);
  mkdir(systemRoot);
  await syncfs(false);

  instance = Module._pilas_create(48000);
  applyStoredBioses();
  applyStoredDsiBioses();
  const firmware = readFile(firmwarePath);
  if (firmware.length > 0) setFirmware(firmware);
  const dsiFirmware = readFile(dsiFirmwarePath);
  if (dsiFirmware.length > 0) setDsiFirmware(dsiFirmware);
  if (fileExists(dsiNandPath)) setDsiNandPath(dsiNandPath);
  applySettings();
  postStorageSizes();
  setRtc();
  post({ type: "ready" });
  loop();
}

function forwardConsole(level, text) {
  if (++consoleMessages > 200) return;
  post({ type: "console", level, text: String(text) });
}

function statePath(slot) {
  return `${stateRoot}/${stateStem}-slot${slot}.pilasav`;
}

function stateMetaPath(slot) {
  return `${stateRoot}/${stateStem}-slot${slot}.json`;
}

function readStateMeta(slot) {
  try {
    const bytes = readFile(stateMetaPath(slot));
    if (!bytes.length) return null;
    return JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
}

function stateSlots() {
  const slots = [];
  for (let slot = 1; slot <= browserStateSlots; slot++) {
    const path = statePath(slot);
    const exists = fileExists(path);
    const meta = exists ? readStateMeta(slot) : null;
    slots.push({
      slot,
      exists,
      size: exists ? fileSize(path) : 0,
      createdAt: meta?.createdAt || "",
      romName: meta?.romName || "",
    });
  }
  return slots;
}

function createStateBytes() {
  if (!romLoaded) throw new Error("Carregue uma ROM primeiro");
  if (!Module._pilas_save_state(instance)) throw new Error(lastError() || "Failed to save state");

  const ptr = Module._pilas_get_state_ptr(instance);
  const len = Module._pilas_get_state_length(instance);
  if (!ptr || len <= 0) throw new Error("Save state is empty");
  return Uint8Array.from(Module.HEAPU8.subarray(ptr, ptr + len));
}

function loadStateBytes(bytes) {
  if (!romLoaded) throw new Error("Carregue uma ROM primeiro");
  if (!bytes?.length) throw new Error("Save state file is empty");

  const ptr = allocBytes(bytes);
  const ok = Module._pilas_load_state(instance, ptr, bytes.length);
  freePtr(ptr);
  if (!ok) throw new Error(lastError() || "Failed to load state");
  resetPacing();
}

async function saveStateSlot({ slot, romName }) {
  const bytes = createStateBytes();
  Module.FS.writeFile(statePath(slot), bytes);
  const meta = { slot, romName, createdAt: new Date().toISOString(), size: bytes.length };
  Module.FS.writeFile(stateMetaPath(slot), encoder.encode(JSON.stringify(meta, null, 2)));
  syncReason = `saveState slot ${slot}`;
  await syncfs(false);
}

async function bootFirmware() {
  if (!Module || !instance || loading) return { ok: false, error: "Core is busy" };
  loading = true;
  try {
    if (romLoaded) await flushSaves(true);
    applySettings();
    if (!Module._pilas_boot_firmware(instance)) return { ok: false, error: lastError() || "Failed to start firmware" };

    romLoaded = true;
    paused = false;
    savePath = "";
    saveDirty = false;
    const mode = settings.consoleMode === "dsi" ? "dsi" : "ds";
    stateStem = `${mode}-firmware-menu`;
    setRtc();
    return { ok: true, stateStem, name: mode === "dsi" ? "DSi firmware menu" : "DS firmware menu" };
  } finally {
    loading = false;
    resetPacing();
  }
}

async function installCia({ ciaBytes, keyBytes, target }) {
  await flushSaves(true);
  paused = true;
  applySettings();

  const ciaPtr = allocBytes(ciaBytes);
  const keyPtr = keyBytes.length ? allocBytes(keyBytes) : 0;
  let ok = 0;
  try {
    ok = Module._pilas_install_dsiware_cia(instance, ciaPtr, ciaBytes.length, target === "sd" ? 1 : 0, keyPtr, keyBytes.length);
  } finally {
    freePtr(ciaPtr);
    freePtr(keyPtr);
  }
  if (!ok) return { ok: false, error: lastError() || "Failed to install CIA" };

  syncReason = "installCia";
  await syncfs(false);
  postStorageSizes();
  return { ok: true };
}

async function downloadImage({ kind }) {
  await syncStorageSnapshot();
  const path = kind === "nand" ? dsiNandPath : (kind === "dldi" ? dldiSdPath : dsiSdPath);
  const bytes = readFile(path);
  if (!bytes.length) return { ok: false, error: "Not stored in the browser yet" };
  return { ok: true, bytes };
}

function pushMic({ pcm }) {
  if (!Module || !instance) return;
  const ptr = Module._malloc(pcm.byteLength);
  Module.HEAP16.set(pcm, ptr >> 1);
  Module._pilas_push_mic_samples(instance, ptr, pcm.length);
  Module._free(ptr);
}

function pollCameraMask() {
  const mask = Module._pilas_camera_active_mask(instance);
  if (mask !== lastCameraMask) {
    lastCameraMask = mask;
    post({ type: "cameraMask", mask });
  }
  return mask;
}

function pushCamera({ frame, selected }) {
  if (!Module || !instance) return;
  const ptr = Module._malloc(frame.byteLength);
  Module.HEAPU32.set(frame, ptr >> 2);
  const activeMask = pollCameraMask();
  const targetMask = activeMask || (1 << selected);
  for (let num = 0; num < 2; num++) {
    if (targetMask & (1 << num)) Module._pilas_push_camera_yuyv(instance, num, ptr, frame.length);
  }
  Module._free(ptr);
}

function pushWifiRx({ packetType, body, tsLow, tsHigh, aid }) {
  if (!Module || !instance) return;
  const ptr = allocBytes(body);
  Module._pilas_push_wifi_rx(instance, packetType, ptr, body.length, tsLow, tsHigh, aid);
  freePtr(ptr);
}

function pumpWifi() {
  if (!wifiEnabled) return;

  let sent = 0;
  while (Module._pilas_wifi_tx_pending(instance) > 0 && sent < 8) {
    const type = Module._pilas_wifi_tx_type(instance);
    const len = Module._pilas_wifi_tx_len(instance);
    const ptr = Module._pilas_wifi_tx_ptr(instance);
    const tsLow = Module._pilas_wifi_tx_timestamp_low(instance) >>> 0;
    const tsHigh = Module._pilas_wifi_tx_timestamp_high(instance) >>> 0;
    const aid = Module._pilas_wifi_tx_aid(instance) & 0xFFFF;
    const body = ptr && len > 0 ? Module.HEAPU8.slice(ptr, ptr + len) : new Uint8Array();
    post({ type: "wifiTx", packetType: type, body, tsLow, tsHigh, aid }, [body.buffer]);
    Module._pilas_wifi_tx_drop(instance);
    sent++;
  }
}

async function loadRom({ name, bytes }) {
  if (!Module || !instance || loading) return { ok: false, error: "Core is busy" };
  loading = true;
  try {
    if (romLoaded) await flushSaves(true);
    applySettings();
    const romHash = await hashRom(bytes, name);
    savePath = `${saveRoot}/${safeName(name)}-${romHash}.sav`;
    const saveBytes = readFile(savePath);

    const romPtr = allocBytes(bytes);
    const savePtr = allocBytes(saveBytes);
    const namePtr = allocString(name);
    const ok = Module._pilas_load_rom(instance, romPtr, bytes.length, savePtr, saveBytes.length, namePtr);
    freePtr(romPtr);
    freePtr(savePtr);
    freePtr(namePtr);

    if (!ok) return { ok: false, error: lastError() || "Failed to load ROM" };

    romLoaded = true;
    paused = false;
    saveDirty = false;
    stateStem = `${safeName(name)}-${romHash}`;
    setRtc();
    return { ok: true, saveStatus: saveBytes.length ? "ok" : "new", stateStem };
  } finally {
    loading = false;
    resetPacing();
  }
}

async function saveSystem({ key, path, bytes, sync = true }) {
  Module.FS.writeFile(path, bytes);
  if (key === "firmware") setFirmware(bytes);
  else if (key === "dsiFirmware") setDsiFirmware(bytes);
  else if (key === "dsiNand") setDsiNandPath(path);
  else if (key === "dsiSd") {
    settings.dsiSd = { ...settings.dsiSd, enabled: true, auto: true };
    setSdCard(Module._pilas_set_dsi_sd_card, true, dsiSdPath, 0);
  } else if (key === "dldiSd") {
    settings.dldi = { ...settings.dldi, enabled: true, auto: true };
    setSdCard(Module._pilas_set_dldi_sd_card, true, dldiSdPath, 0);
  } else if (key === "dsiBios9" || key === "dsiBios7") applyStoredDsiBioses();
  else applyStoredBioses();

  if (sync) {
    syncReason = `saveSystem ${key}`;
    await syncfs(false);
  }
  postStorageSizes();
}

function setRtc() {
  if (!Module || !instance) return;
  const now = new Date();
  Module._pilas_set_rtc(instance, now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds());
}

// Run loop

function resetPacing() {
  inFlight = 0;
  clearAudio();
}

function clearAudio() {
  audioPort?.postMessage({ type: "clear" });
}

function drainAudio() {
  if (!Module || !instance || !audioBufferPtr) return;
  for (let i = 0; i < 16; i++) {
    if (Module._pilas_pull_audio(instance, audioBufferPtr, audioChunkFrames) <= 0) break;
  }
}

function pumpAudio() {
  if (!audioBufferPtr) audioBufferPtr = Module._malloc(audioChunkFrames * 2 * 2);
  const frames = Module._pilas_pull_audio(instance, audioBufferPtr, audioChunkFrames);
  if (frames <= 0 || !audioPort) return;

  const start = audioBufferPtr >> 1;
  const pcm = Module.HEAP16.subarray(start, start + frames * 2);
  const samples = new Float32Array(frames * 2);
  for (let i = 0; i < pcm.length; i++) samples[i] = Math.max(-1, Math.min(1, pcm[i] / 32768));
  audioPort.postMessage({ type: "samples", samples }, [samples.buffer]);
}

function postFrame(frames, emuMs, emuMaxMs, audioMs) {
  const ptr = Module._pilas_get_framebuffer_ptr(instance);
  const size = Module._pilas_get_framebuffer_size(instance);
  if (!ptr || size < frameBytes) {
    post({ type: "frame", frames, emuMs, emuMaxMs, audioMs, buffer: null });
    return;
  }

  const copy = Module.HEAPU8.slice(ptr, ptr + frameBytes);
  inFlight++;
  post({ type: "frame", frames, emuMs, emuMaxMs, audioMs, buffer: copy.buffer }, [copy.buffer]);
}

async function loop() {
  let last = performance.now();
  let accumulator = 0;
  let lastSavePoll = 0;
  let lastRtc = 0;
  let lastCameraPoll = 0;

  for (;;) {
    const now = performance.now();
    if (!active || !romLoaded || paused || loading) {
      last = now;
      accumulator = 0;
      await sleep(8);
      continue;
    }

    accumulator += Math.min(now - last, maxCatchUpMs);
    last = now;

    // Frames are treated as due a little early so the core stays ahead of the display.
    let frames = 0;
    while (accumulator + leadMs >= frameIntervalMs && frames < maxFramesPerStep && inFlight < maxInFlight) {
      const frameStart = performance.now();
      Module._pilas_run_frame(instance);
      const frameEnd = performance.now();
      pumpAudio();
      pumpWifi();
      const pumpEnd = performance.now();
      if (slow > 1) spin((pumpEnd - frameStart) * (slow - 1));
      accumulator -= frameIntervalMs;
      frames++;
      postFrame(1, (frameEnd - frameStart) * slow, (frameEnd - frameStart) * slow, (pumpEnd - frameEnd) * slow);
    }

    // Far behind after a stall: give up the lag instead of racing to catch up.
    if (accumulator > frameIntervalMs * 2) accumulator = frameIntervalMs;

    if (now - lastSavePoll >= savePollIntervalMs) {
      flushSaves(false);
      pollStorageChanges(now);
      lastSavePoll = now;
    }

    if (now - lastRtc > 1000) {
      setRtc();
      lastRtc = now;
    }

    if (now - lastCameraPoll > 500) {
      pollCameraMask();
      lastCameraPoll = now;
    }

    // Wait for the next frame to be due, or for the display to catch up.
    await sleep(inFlight >= maxInFlight ? 2 : Math.max(1, frameIntervalMs - (accumulator + leadMs) - 1));
  }
}

// Messages

self.onmessage = async (event) => {
  const message = event.data;
  try {
    switch (message.type) {
      case "init":
        await init(message);
        break;
      case "settings":
        settings = message.settings;
        applySettings();
        break;
      case "loadRom":
        reply(message.id, await loadRom(message));
        break;
      case "bootFirmware":
        reply(message.id, await bootFirmware());
        break;
      case "installCia":
        reply(message.id, await installCia(message));
        break;
      case "downloadImage":
        reply(message.id, await downloadImage(message));
        break;
      case "saveSystem":
        await saveSystem(message);
        reply(message.id, { ok: true });
        break;
      case "stateSlots":
        reply(message.id, { ok: true, slots: stateSlots() });
        break;
      case "stateCreate":
        reply(message.id, { ok: true, bytes: createStateBytes() });
        break;
      case "stateLoad":
        loadStateBytes(message.bytes);
        reply(message.id, { ok: true });
        break;
      case "stateSaveSlot":
        await saveStateSlot(message);
        reply(message.id, { ok: true });
        break;
      case "stateLoadSlot":
        loadStateBytes(readFile(statePath(message.slot)));
        reply(message.id, { ok: true });
        break;
      case "mic":
        pushMic(message);
        break;
      case "camera":
        pushCamera(message);
        break;
      case "wifiEnable":
        wifiEnabled = !!message.enabled;
        if (Module && instance) Module._pilas_set_wifi_bridge_enabled(instance, wifiEnabled ? 1 : 0);
        break;
      case "wifiRx":
        pushWifiRx(message);
        break;
      case "key":
        if (Module && instance) Module._pilas_set_key_mask(instance, message.mask);
        break;
      case "touch":
        if (Module && instance) Module._pilas_set_touch(instance, message.x, message.y, message.down ? 1 : 0);
        break;
      case "pause":
        paused = message.paused;
        if (paused) await flushSaves(true);
        else resetPacing();
        break;
      case "reset":
        if (Module && instance) {
          const ok = Module._pilas_reset(instance);
          if (ok) {
            paused = false;
            resetPacing();
          }
          reply(message.id, { ok: !!ok, error: ok ? "" : lastError() || "Reset failed" });
        }
        break;
      case "frameShown":
        inFlight = Math.max(0, inFlight - message.count);
        break;
      case "active":
        active = message.active;
        if (active) {
          resetPacing();
          drainAudio();
        } else {
          await flushSaves(false);
        }
        break;
      case "audioPort":
        audioPort = message.port;
        break;
      case "flush":
        await flushSaves(!!message.force);
        break;
      default:
        break;
    }
  } catch (error) {
    perfEvent("core-error", String(error?.stack || error));
    if (message.id !== undefined) reply(message.id, { ok: false, error: String(error?.message || error) });
  }
};
