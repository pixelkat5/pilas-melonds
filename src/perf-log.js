// Lightweight performance recorder. Collects one summary sample per second plus
// notable events, and exports everything as a JSON file for diagnosing slow devices.

const maxSamples = 900;
const maxEvents = 400;
const maxStalls = 150;

function round(value, digits = 2) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[index];
}

function newBucket(startedAt) {
  return {
    startedAt,
    ticks: 0,
    deltaSum: 0,
    deltaMax: 0,
    hitches33: 0,
    hitches50: 0,
    hitches100: 0,
    emuFrames: 0,
    emuMsSum: 0,
    emuMsMax: 0,
    audioMsSum: 0,
    renderMsSum: 0,
    renderMsMax: 0,
    tickMsMax: 0,
    capped: 0,
    longTasks: 0,
    longTaskMsMax: 0,
    presented: 0,
    repeats: 0,
  };
}

export class PerfLog {
  constructor() {
    this.startedAt = performance.now();
    this.startedWall = new Date().toISOString();
    this.samples = [];
    this.events = [];
    this.stalls = [];
    this.bucket = newBucket(this.startedAt);
    this.lastTickAt = 0;
    this.audioUnderruns = 0;
    this.audioQueueFrames = null;
    this.device = null;
    this.getContext = () => ({});
    this.spans = [];
    this.timerLagMax = 0;
    this.consoleEvents = 0;

    this.observeLongTasks();
    this.startHeartbeat();
  }

  // A timer that should fire every 50 ms. If rAF stalls while this lags too, JS was blocked.
  // If rAF stalls but this stays on time, the browser delayed frames instead.
  startHeartbeat() {
    let expected = performance.now() + 50;
    setInterval(() => {
      const now = performance.now();
      this.timerLagMax = Math.max(this.timerLagMax, now - expected);
      expected = now + 50;
    }, 50);
  }

  // Records how long a section of work took, so stalls can be matched to what ran.
  // Pass the performance.now() taken before the work.
  span(name, startedAt) {
    const end = performance.now();
    const ms = end - startedAt;
    if (ms < 2) return;
    this.spans.push({ name, at: end, ms });
    if (this.spans.length > 80) this.spans.shift();
  }

  recentSpans(sinceMs) {
    return this.spans
      .filter((s) => s.at >= sinceMs)
      .map((s) => `${s.name} ${round(s.ms, 1)}ms @${round(s.at - this.startedAt, 0)}`);
  }

  observeLongTasks() {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this.bucket.longTasks++;
          this.bucket.longTaskMsMax = Math.max(this.bucket.longTaskMsMax, entry.duration);
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
    } catch {
      // Long task API is not available everywhere.
    }
  }

  // Supplies live app state (renderer, settings, audio) at export and sample time.
  setContextProvider(fn) {
    this.getContext = fn;
  }

  async collectDevice(extra = {}) {
    const nav = navigator;
    const device = {
      userAgent: nav.userAgent,
      platform: nav.platform,
      hardwareConcurrency: nav.hardwareConcurrency ?? null,
      deviceMemoryGB: nav.deviceMemory ?? null,
      language: nav.language,
      screen: `${screen.width}x${screen.height}`,
      devicePixelRatio: window.devicePixelRatio,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      coarsePointer: matchMedia("(pointer: coarse)").matches,
      crossOriginIsolated: window.crossOriginIsolated === true,
      sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
      connection: nav.connection
        ? { type: nav.connection.effectiveType, downlink: nav.connection.downlink, saveData: nav.connection.saveData }
        : null,
      ...extra,
    };

    try {
      const uaData = nav.userAgentData;
      if (uaData?.getHighEntropyValues) {
        const high = await uaData.getHighEntropyValues(["model", "platformVersion", "architecture"]);
        device.model = high.model || null;
        device.platformVersion = high.platformVersion || null;
        device.architecture = high.architecture || null;
      }
    } catch {
    }

    try {
      const probe = document.createElement("canvas");
      const gl = probe.getContext("webgl2") || probe.getContext("webgl");
      if (gl) {
        const info = gl.getExtension("WEBGL_debug_renderer_info");
        device.gpu = info
          ? { vendor: gl.getParameter(info.UNMASKED_VENDOR_WEBGL), renderer: gl.getParameter(info.UNMASKED_RENDERER_WEBGL) }
          : { vendor: gl.getParameter(gl.VENDOR), renderer: gl.getParameter(gl.RENDERER) };
        device.webgl2 = typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext;
      } else {
        device.gpu = null;
      }
    } catch {
    }

    try {
      device.webgpu = "gpu" in nav;
      if (nav.getBattery) {
        const battery = await nav.getBattery();
        device.battery = { level: battery.level, charging: battery.charging };
      }
    } catch {
    }

    this.device = device;
  }

  event(type, detail) {
    // Emulator console spam must not push stall events out of the ring.
    if (type.startsWith("console.") && ++this.consoleEvents > 150) return;
    const entry = { t: round(performance.now() - this.startedAt, 0), type, detail: detail ?? null };

    // Stalls can number in the thousands on a slow device, so they get their own ring and
    // never push load, storage and error events out of the main one.
    if (type === "stall") {
      this.stalls.push(entry);
      if (this.stalls.length > maxStalls) this.stalls.shift();
      return;
    }

    this.events.push(entry);
    if (this.events.length > maxEvents) this.events.shift();
  }

  audioStats(fill, rate) {
    this.audioFill = fill;
    this.audioRate = rate;
  }

  audioUnderrun(queueFrames) {
    this.audioUnderruns++;
    if (typeof queueFrames === "number") this.audioQueueFrames = queueFrames;
  }

  // Called once per emulated rAF tick with the timings measured by the loop.
  tick(now, info) {
    const bucket = this.bucket;
    if (this.lastTickAt) {
      const delta = now - this.lastTickAt;
      bucket.deltaSum += delta;
      bucket.deltaMax = Math.max(bucket.deltaMax, delta);
      if (delta > 33.4) bucket.hitches33++;
      if (delta > 50) bucket.hitches50++;
      if (delta > 100) {
        bucket.hitches100++;
        this.event("stall", {
          gapMs: round(delta, 0),
          timerLagMs: round(this.timerLagMax, 0),
          // Spans that finished inside the gap or in the tick just before it.
          spans: this.recentSpans(now - delta - 40),
        });
      }
    }
    this.lastTickAt = now;

    bucket.ticks++;
    // Worker mode only: how many display ticks had a new frame and how many had to repeat the old one.
    if (info.presented !== undefined) {
      bucket.presented += info.presented;
      if (!info.presented) bucket.repeats++;
    }
    bucket.emuFrames += info.frames;
    bucket.emuMsSum += info.emuMs;
    bucket.emuMsMax = Math.max(bucket.emuMsMax, info.emuMaxMs);
    bucket.audioMsSum += info.audioMs;
    bucket.renderMsSum += info.renderMs;
    bucket.renderMsMax = Math.max(bucket.renderMsMax, info.renderMs);
    bucket.tickMsMax = Math.max(bucket.tickMsMax, info.totalMs);
    if (info.capped) bucket.capped++;

    if (now - bucket.startedAt >= 1000) this.closeBucket(now);
  }

 
  idle() {
    this.lastTickAt = 0;
  }

  closeBucket(now) {
    const b = this.bucket;
    const seconds = Math.max((now - b.startedAt) / 1000, 0.001);
    const sample = {
      t: round((now - this.startedAt) / 1000, 1),
      fps: round(b.emuFrames / seconds, 1),
      rafHz: round(b.ticks / seconds, 1),
      rafAvgMs: b.ticks > 1 ? round(b.deltaSum / (b.ticks - 1), 1) : 0,
      rafMaxMs: round(b.deltaMax, 1),
      hitch33: b.hitches33,
      hitch50: b.hitches50,
      hitch100: b.hitches100,
      emuAvgMs: b.emuFrames ? round(b.emuMsSum / b.emuFrames, 2) : 0,
      emuMaxMs: round(b.emuMsMax, 2),
      audioMs: round(b.audioMsSum, 1),
      renderAvgMs: b.ticks ? round(b.renderMsSum / b.ticks, 2) : 0,
      renderMaxMs: round(b.renderMsMax, 2),
      tickMaxMs: round(b.tickMsMax, 1),
      timerLagMaxMs: round(this.timerLagMax, 0),
      capped: b.capped,
      longTasks: b.longTasks,
      longTaskMaxMs: round(b.longTaskMsMax, 0),
      underruns: this.audioUnderruns,
      audioFill: this.audioFill,
      audioRate: this.audioRate === undefined ? undefined : round(this.audioRate, 3),
    };

    const memory = performance.memory;
    if (memory) sample.heapMB = round(memory.usedJSHeapSize / 1048576, 1);

    this.timerLagMax = 0;
    if (b.presented || b.repeats) {
      sample.presented = b.presented;
      sample.repeats = b.repeats;
    }
    this.samples.push(sample);
    if (this.samples.length > maxSamples) this.samples.shift();
    this.bucket = newBucket(now);
  }

  summary() {
    const active = this.samples.filter((s) => s.fps > 0);
    if (!active.length) return null;

    const fps = active.map((s) => s.fps).sort((a, b) => a - b);
    const emu = active.map((s) => s.emuAvgMs).sort((a, b) => a - b);
    const sum = (key) => this.samples.reduce((total, s) => total + s[key], 0);

    return {
      activeSeconds: active.length,
      fpsAvg: round(fps.reduce((a, b) => a + b, 0) / fps.length, 1),
      fpsMin: fps[0],
      fpsP5: percentile(fps, 0.05),
      fpsMedian: percentile(fps, 0.5),
      emuAvgMsMedian: percentile(emu, 0.5),
      emuAvgMsP95: percentile(emu, 0.95),
      emuMaxMsWorst: Math.max(...active.map((s) => s.emuMaxMs)),
      renderAvgMsMedian: percentile(active.map((s) => s.renderAvgMs).sort((a, b) => a - b), 0.5),
      secondsBelow55fps: active.filter((s) => s.fps < 55).length,
      secondsBelow30fps: active.filter((s) => s.fps < 30).length,
      hitches33: sum("hitch33"),
      hitches50: sum("hitch50"),
      hitches100: sum("hitch100"),
      cappedTicks: sum("capped"),
      longTasks: sum("longTasks"),
      audioUnderruns: this.audioUnderruns,
      frameBudgetMs: round(1000 / 59.8261, 2),
    };
  }

  snapshot() {
    return {
      format: "pilas-perf-log-v1",
      exportedAt: new Date().toISOString(),
      sessionStartedAt: this.startedWall,
      sessionSeconds: round((performance.now() - this.startedAt) / 1000, 1),
      notes: "emuAvgMs is wall time of one _pilas_run_frame call. frameBudgetMs is the limit for full speed. capped counts ticks where the emulator could not catch up. Samples are one per second.",
      device: this.device,
      state: this.getContext(),
      summary: this.summary(),
      events: this.events,
      stalls: this.stalls,
      samples: this.samples,
    };
  }

  toBlob() {
    return new Blob([JSON.stringify(this.snapshot(), null, 1)], { type: "application/json" });
  }
}
