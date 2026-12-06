class SpeechInputProcessor extends AudioWorkletProcessor {
  frame = new Float32Array(Math.floor(Math.round(sampleRate) / 50));
  offset = 0;

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    let position = 0;
    while (position < channel.length) {
      const count = Math.min(channel.length - position, this.frame.length - this.offset);
      this.frame.set(channel.subarray(position, position + count), this.offset);
      this.offset += count;
      position += count;
      if (this.offset === this.frame.length) {
        const frame = this.frame;
        this.frame = new Float32Array(frame.length);
        this.offset = 0;
        this.port.postMessage(frame.buffer, [frame.buffer]);
      }
    }
    return true;
  }
}

registerProcessor("speech-input", SpeechInputProcessor);
