// Plays the samples the emulator produces. When the emulator runs slower than full speed the
// buffer would run dry again and again, each time cutting the sound and re-priming. Instead the
// playback rate follows the buffer fill, so a slow emulator plays slightly slower and lower
// pitched rather than crackling.
class PilasAudioWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ringFrames = 16384;
    this.mask = this.ringFrames - 1;
    this.ring = new Float32Array(this.ringFrames * 2);
    this.writePos = 0;
    this.readPos = 0;
    this.primed = false;
    this.lastLeft = 0;
    this.lastRight = 0;
    this.fadeIn = 0;
    this.fadeInFrames = 128;
    this.prebufferFrames = 1600;
    this.targetFrames = 2400;
    this.maxBufferedFrames = 7200;
    this.minRate = 0.3;
    this.maxRate = 1.04;
    this.fillAverage = 0;
    this.rate = 1;
    // How fast the emulator is producing audio compared with real time, measured over short windows.
    this.productionRate = 1;
    this.windowStart = currentTime;
    this.windowReceived = 0;
    this.blocks = 0;

    const handle = (event) => {
      const data = event.data;
      if (!data) return;

      if (data.type === "attach" && data.port) {
        // Samples can also arrive straight from the core worker over this port.
        data.port.onmessage = handle;
      } else if (data.type === "samples" && data.samples) {
        const samples = data.samples;
        const frames = samples.length >> 1;
        for (let i = 0; i < frames; i++) {
          const index = ((this.writePos + i) & this.mask) * 2;
          this.ring[index] = samples[i * 2];
          this.ring[index + 1] = samples[i * 2 + 1];
        }
        this.writePos += frames;
        this.windowReceived += frames;

        // Far too much queued, the emulator got ahead. Skip to the target to keep latency down.
        if (this.writePos - this.readPos > this.maxBufferedFrames) {
          this.readPos = this.writePos - this.targetFrames;
        }
      } else if (data.type === "capture") {
        // Test only: keep a copy of what is played so it can be analysed.
        this.captured = data.enabled ? [] : this.captured;
        this.capturing = !!data.enabled;
      } else if (data.type === "dump") {
        const total = (this.captured || []).reduce((n, chunk) => n + chunk.length, 0);
        const out = new Float32Array(total);
        let at = 0;
        for (const chunk of this.captured || []) {
          out.set(chunk, at);
          at += chunk.length;
        }
        this.port.postMessage({ type: "captured", samples: out }, [out.buffer]);
      } else if (data.type === "clear") {
        this.readPos = this.writePos;
        this.primed = false;
        this.fadeIn = 0;
      }
    };
    this.port.onmessage = handle;
  }

  process(_, outputs) {
    const output = outputs[0];
    const left = output[0];
    const right = output[1] || output[0];
    const count = left.length;

    if (!this.primed) {
      if (this.writePos - this.readPos >= this.prebufferFrames) {
        this.primed = true;
        this.fadeIn = 0;
        this.lastLeft = 0;
        this.lastRight = 0;
        this.fillAverage = this.writePos - this.readPos;
      } else {
        left.fill(0);
        if (right !== left) right.fill(0);
        return true;
      }
    }

    const windowSeconds = currentTime - this.windowStart;
    if (windowSeconds >= 0.25) {
      const measured = this.windowReceived / (windowSeconds * sampleRate);
      this.productionRate += (measured - this.productionRate) * 0.5;
      this.windowReceived = 0;
      this.windowStart = currentTime;
    }

    const available = this.writePos - this.readPos;
    this.fillAverage += (available - this.fillAverage) * 0.01;
    const error = (this.fillAverage - this.targetFrames) / this.targetFrames;
    // Gentle near the target, much steeper once the buffer is clearly draining. A core running at
    // 40% speed then plays at about 0.4 and stays continuous instead of cutting in and out.
    const desired = error > -0.15 ? 1 + error * 0.3 : 0.955 + (error + 0.15) * 1.5;
    // Play at the speed the emulator produces audio, the fill correction only trims around that.
    let rate = Math.min(this.maxRate, Math.max(this.minRate, this.productionRate * desired));
    // About to run dry: slow down right away rather than waiting for the average to follow.
    if (available < 480) rate *= 0.4 + 0.6 * (available / 480);
    this.rate = rate;

    for (let i = 0; i < count; i++) {
      const base = Math.floor(this.readPos);
      if (this.writePos - base < 2) {
        this.primed = false;
        this.readPos = this.writePos;
        this.port.postMessage({ type: "underrun" });
        const remaining = count - i;
        for (let j = i; j < count; j++) {
          const g = 1 - (j - i + 1) / remaining;
          left[j] = this.lastLeft * g;
          right[j] = this.lastRight * g;
        }
        this.lastLeft = 0;
        this.lastRight = 0;
        return true;
      }

      const fraction = this.readPos - base;
      const first = (base & this.mask) * 2;
      const second = ((base + 1) & this.mask) * 2;
      let l = this.ring[first] + (this.ring[second] - this.ring[first]) * fraction;
      let r = this.ring[first + 1] + (this.ring[second + 1] - this.ring[first + 1]) * fraction;
      if (this.fadeIn < this.fadeInFrames) {
        const g = (++this.fadeIn) / this.fadeInFrames;
        l *= g;
        r *= g;
      }
      this.lastLeft = l;
      this.lastRight = r;
      left[i] = l;
      right[i] = r;
      this.readPos += rate;
    }

    if (this.capturing && this.captured.length < 24000) this.captured.push(Float32Array.from(left));

    if (++this.blocks >= 375) {
      this.blocks = 0;
      this.port.postMessage({ type: "stats", fill: this.writePos - this.readPos, rate: this.rate });
    }

    return true;
  }
}

registerProcessor("pilas-audio-worklet", PilasAudioWorklet);
