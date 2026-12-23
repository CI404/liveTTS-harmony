import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

async function load(name) {
  const path = new URL('../entry/src/main/ets/services/audio/' + name + '.ets', import.meta.url);
  const js = stripTypeScriptTypes(readFileSync(path, 'utf8'));
  return (await import('data:text/javascript,' + encodeURIComponent(js)))[name];
}
const PlaybackPcm = await load('PlaybackPcm');
const LipEnvelope = await load('LipEnvelope');

// 2.0.1 的整段 Float32 重采样、量化与写入切片作为对照。
function legacy(src, rate) {
  const ratio = 48000 / rate;
  const tmp = rate === 48000 ? src : new Float32Array(Math.floor(src.length * ratio));
  if (tmp !== src) {
    for (let i = 0; i < tmp.length; i++) {
      const pos = i / ratio, j = Math.floor(pos), f = pos - j;
      tmp[i] = src[j] * (1 - f) + src[Math.min(j + 1, src.length - 1)] * f;
    }
  }
  const out = new Int16Array(tmp.length);
  for (let i = 0; i < tmp.length; i++) {
    let v = tmp[i];
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    out[i] = Math.round(v * 32767);
  }
  return out.buffer;
}
function envelope(src, rate) {
  const hop = Math.max(1, Math.floor(rate * 0.02)), frames = [];
  for (let i = 0; i + hop <= src.length; i += hop) {
    let sum = 0;
    for (let j = i; j < i + hop; j++) sum += src[j] * src[j];
    frames.push(Math.sqrt(sum / hop));
  }
  const max = Math.max(1e-6, ...frames);
  return frames.map(v => Math.round(v / max * 0.85 * 100) / 100);
}
let seed = 123;
function signal(n) {
  return Float32Array.from({length:n}, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 2 ** 32 - 0.5) * 2.4;
  });
}
let cases = 0, samples = 0;
for (const rate of [8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000]) {
  for (const src of [new Float32Array(1000), Float32Array.of(-2,-1,0,1,2),
    ...[0,1,2,4095,4096,4097,8193,rate * 3 + 17].map(signal)]) {
    const ref = legacy(src, rate), stream = new PlaybackPcm(src, rate);
    assert.equal(stream.durationMs, ref.byteLength / 2 / 48000 * 1000);
    for (let i = 0; i < ref.byteLength; i += 8192) {
      assert.deepEqual(stream.nextBlock(), ref.slice(i, i + 8192));
    }
    assert.equal(stream.nextBlock().byteLength, 0);
    assert.deepEqual(LipEnvelope.fromPcm(src, rate), envelope(src, rate));
    samples += ref.byteLength / 2;
    cases++;
  }
}
for (const rate of [NaN, 0, -1, Infinity]) assert.throws(() => new PlaybackPcm(signal(1), rate));
console.log('PASS', {cases, samples});
if (process.argv.includes('--bench')) {
  const src = signal(22050 * 10);
  function measure(old) {
    const start = performance.now();
    const pcm = old ? legacy(src, 22050) : new PlaybackPcm(src, 22050);
    let bytes = 0, first;
    while (true) {
      const block = old ? pcm.slice(bytes, bytes + 8192) : pcm.nextBlock();
      if (!block.byteLength) break;
      if (!bytes) first = performance.now() - start;
      bytes += block.byteLength;
    }
    assert.equal(bytes, 960000);
    return [first, performance.now() - start];
  }
  const results = [[], []];
  for (let i = 0; i < 35; i++) {
    for (const k of [i % 2, 1 - i % 2]) {
      const times = measure(k === 0);
      if (i >= 10) results[k].push(times);
    }
  }
  for (const rows of results) {
    console.log(rows === results[0] ? 'legacy' : 'stream', 'first/all ms',
      [0,1].map(k => rows.map(r => r[k]).sort((a,b) => a-b)[12].toFixed(4)));
  }
}

// 用替身只模拟 AudioKit，实际执行 VitsEngine 的写入、打断和重新播放逻辑。
const source = readFileSync(new URL('../entry/src/main/ets/services/VitsEngine.ets', import.meta.url), 'utf8');
const body = stripTypeScriptTypes(source.replace(/^import .*$/gm, '').replace(/^export /gm, ''));
const events = [];
let cancel = true;
const renderer = {
  async start() { events.push('start'); },
  async flush() { events.push('flush'); },
  async write(buf) {
    events.push(buf.byteLength);
    if (cancel) engine.interrupt();
    return buf.byteLength;
  },
};
const audio = {
  AudioSamplingRate: {}, AudioChannel: {}, AudioSampleFormat: {}, AudioEncodingType: {}, StreamUsage: {},
  async createAudioRenderer() { return renderer; },
};
const engine = new Function('PlaybackPcm', 'audio', body + '\nreturn new VitsEngine();')(PlaybackPcm, audio);
const play = () => engine.play(signal(2205), () => events.push('ready'), flag => events.push(flag));
await play();
cancel = false;
await play();
assert.deepEqual(events, ['start', 'ready', 8192, 'flush', true, 'ready', 8192, 1408, false]);
console.log('PASS renderer interrupt, flush and replay');
