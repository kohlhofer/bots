// An audio worklet: hands the microphone's samples to the page in blocks of 20 ms. It runs on the audio thread and shares nothing with the page's modules;
// the page loads it by URL (/ui/plugins/voice/tap.js, from the voice plugin's ui folder), because a script policy of 'self' refuses the blob: URL it could otherwise be built from.
class Tap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.n = Math.round(sampleRate * 0.02);
    this.buf = new Float32Array(this.n);
    this.k = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.k++] = ch[i];
        if (this.k === this.n) { this.port.postMessage(this.buf.slice()); this.k = 0; }
      }
    }
    return true;
  }
}
registerProcessor("tap", Tap);
