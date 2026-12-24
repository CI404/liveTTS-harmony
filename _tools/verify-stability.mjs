// Node 24. 使用真实 ArkTS 逻辑，替换音频硬件、文件系统和计时器。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
const source = path => readFileSync(new URL('../entry/src/main/ets/' + path + '.ets', import.meta.url), 'utf8');
function load(names, deps = {}) {
  const body = names.map(name => source('services/' + name).replace(/^import .*$/gm, '').replace(/^export /gm, '')).join('\n');
  return new Function(...Object.keys(deps), stripTypeScriptTypes(body) +
    '\nreturn [' + names.map(n => n.split('/').pop()).join(',') + ']')(...Object.values(deps));
}
let listeners, sid, finish, micStops = 0, micReleases = 0;
const engine = {
  setListener(v) { listeners = v; }, startListening(v) { sid = v.sessionId; },
  finish(id) { finish(id); }, cancel() {}, shutdown() {}
};
const audio = {
  AudioSamplingRate:{}, AudioChannel:{}, AudioSampleFormat:{}, AudioEncodingType:{}, SourceType:{}, StreamUsage:{},
  async createAudioCapturer() {
    return { on(){}, off(){}, start(){}, stop(){micStops++;}, release(){micReleases++;} };
  }
};
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const [Speech, Voice] = load(['SpeechInput','VoiceInputController'], {
  audio, speechRecognizer:{async createEngine(){return engine;}},
  setTimeout: (cb, ms) => setTimeout(cb, Math.min(25, ms))
});
const voice = new Voice(), sent=[], drafts=[], state=[], messages=[];
voice.onState = v => state.push(v);
voice.onDraft = t => drafts.push(t);
const tap = (ok = true) => voice.toggle(async () => ok, msg => messages.push(msg), async t => sent.push(t));
await tap(false);
assert.equal(state.includes(true),false);
for (const end of ['onComplete','onError']) {
  await tap();
  assert.equal(state.at(-1),true);
  listeners[end](sid,0,'');
  await tick();
  assert.equal(state.at(-1),false);
}
assert.deepEqual([micStops,micReleases],[2,2]);
const stale = sid;
await tap();
listeners.onError(stale,1,'');
assert.equal(state.at(-1),true);
listeners.onResult(sid,{result:'partial', isFinal:false});
finish = id => setTimeout(() => listeners.onResult(id,{result:'final',isFinal:true}),2);
await tap();
assert.deepEqual(sent,['final']);
await tap();
finish = () => {};
await tap();
assert.match(messages.at(-1),/超时/);
await tap();
listeners.onResult(sid,{result:'draft', isFinal:true});
listeners.onComplete(sid,'');
assert.deepEqual(drafts,['draft']);
await tap();
const pending = tap();
voice.cancel();
await pending;
assert.deepEqual(sent,['final']);
assert.equal(micReleases,6);
let create;
const savedCreate=audio.createAudioCapturer;
audio.createAudioCapturer=()=>new Promise(r=>{create=r;});
const opening=tap();
await tick();
voice.cancel();
create(await savedCreate());
await opening;
assert.equal(micReleases,7);
assert.equal(state.at(-1),false);
audio.createAudioCapturer=async()=>{throw Error('permission');};
await tap();
assert.equal(state.at(-1),false);
voice.destroy();
console.log('PASS ASR: denial, completion, error, stale callbacks, final text, timeout, cancel, late open');

const [, Vits] = load(['audio/PlaybackPcm','VitsEngine'],{audio});
let created=0, released=0, written=0, failStart=false;
audio.createAudioRenderer=async()=>{
  created++;
  return {
    async start(){if(failStart) throw Error('no renderer');},
    async write(b){const n=Math.min(8,b.byteLength); written+=n; return n;},
    async flush(){}, async stop(){}, async release(){released++;}
  };
};
const v=new Vits();
v.meta={sample_rate:48000};
const play=()=>v.play(new Float32Array(12));
await Promise.all([play(),play()]);
await v.releaseAudio();
assert.deepEqual([created,released,written],[1,1,48]);
failStart=true;
await assert.rejects(play(), /no renderer/);
assert.equal(released,2);
failStart=false;
const events=[];
await Promise.all([v.play(new Float32Array(10),undefined,f=>events.push(f)), v.releaseAudio()]);
assert.deepEqual(events,[true]);
let settle;
v.synthImpl=()=>new Promise(resolve=>{settle=resolve;});
await assert.rejects(v.synthWithTimeout([1],0,5),/timeout/);
await assert.rejects(v.synth([2],null),/上一句/);
settle({});
await tick();
v.synthImpl=async()=>123;
assert.equal(await v.synth([3],null),123);
console.log('PASS VITS: concurrent first play, short writes, failed start, cancellation, timeout and recovery');

const writes=[], closed=[], removed=[];
let reads=0;
const fileIo={
  OpenMode:{},openSync(path){return {fd:path};},closeSync(file){closed.push(file.fd);},
  async read(fd,b){if(reads++) return 0; new Uint8Array(b).set([1,2,3,4,5]);return 5;},
  async write(fd,b,opt){const n=Math.min(opt.length,3);writes.push(...new Uint8Array(b,0,n));return n;},
  accessSync(){return true;},statSync(){return {size:600*1048576};},
  readSync(fd,b){new Uint8Array(b).set([71,71,85,70]);return 4;},
  renameSync(){throw Error('rename failed');},unlinkSync(p){removed.push(p);}
};
const [Transfer, Import] = load(['FileTransfer','PersonaImport'],{fileIo});
assert.equal(await Transfer.copy('from','to',null,null),5);
assert.deepEqual(writes,[1,2,3,4,5]);
assert.deepEqual(closed,['from','to']);
assert.equal(await Transfer.copy('from','to',null,()=>true),-1);
reads=0;
fileIo.write=async()=>0;
await assert.rejects(Transfer.copy('from','to',null,null),/不完整/);
Transfer.copy=async()=>600*1048576;
const upload=new Import('sandbox');
await upload.prepare('input',()=>{});
assert.throws(()=>upload.commit(),/rename failed/);
upload.discard();
assert.deepEqual(removed,[upload.staged]);
fileIo.readSync=()=>4;
await assert.rejects(upload.prepare('bad',()=>{}), /GGUF/);
assert.equal(removed.includes(upload.destination),false);
const [Inbox]=load(['DebugInbox'],{BuildProfile:{DEBUG:false},fileIo,setInterval:()=>assert.fail('release polling')});
Inbox.start('sandbox',()=>{});
assert.equal(Inbox.DEBUG_ENABLED,false);
console.log('PASS copy and import: short write, cancellation, zero write, bad header, rename failure, release debug gate');

const [Sse,Currency] = load(['CloudSseParser','CurrencyCatalog']);
const calculate = new Function(stripTypeScriptTypes(source('services/CalcParser').replace(/^export /gm,''))+'\nreturn evalExpression;')();
const input = ': ping\r\nevent: reply\r\ndata: first\r\ndata: second\r\n\r\ndata: [DONE]\n\ndata: tail';
const expected = [{event:'reply',data:'first\nsecond'},{event:'message',data:'[DONE]'},{event:'message',data:'tail'}];
for(let split=0;split<=input.length;split++){
  const parser=new Sse();
  assert.deepEqual([...parser.feed(input.slice(0,split)),...parser.feed(''),...parser.feed(input.slice(split)),...parser.flush()],expected);
}
const parser=new Sse();
assert.deepEqual([...Array.from(input).flatMap(c=>parser.feed(c)),...parser.flush()],expected);
const catalog=new Currency();
assert.equal(new Set(catalog.pattern.split('|')).size,81);
assert.equal(catalog.code('台幣'),'TWD');
assert.equal(catalog.code('usd'),'USD');
assert.equal(catalog.label('CNY'),'人民币');
assert.equal(catalog.label('unknown'),'unknown');
assert.equal(calculate('2*(3+5)'),16);
assert.equal(calculate('50%'),0.5);
assert.ok(Number.isNaN(calculate('1/0')));
assert.ok(Number.isNaN(calculate('2abc')));
console.log('PASS SSE: all',input.length+1,'split points and character-wise streaming, currencies, calculator');

const page=source('pages/Cards');
const auto=page.slice(page.indexOf('  private async autoSync('),page.indexOf('  /** 手动「同步」'));
const makePage=new Function(stripTypeScriptTypes('class TestPage { '+auto+' }')+'\nreturn new TestPage();');
for(const [force,changed,expectedRefresh] of [[false,false,0],[false,true,1],[true,false,1]]) {
  let refreshes=0;
  const view=makePage();
  view.rootUri='library';view.setCancel=()=>{};view.refreshDevMode=()=>{};
  view.cards={async syncPublicCards(progress,cancel,root,installed){if(changed) installed();return 'ok';}};
  view.refresh=scan=>{assert.equal(scan,true);refreshes++;};
  await view.autoSync(force);
  assert.equal(refreshes,expectedRefresh);
  assert.equal(view.rootBusy,false);
}
console.log('PASS auto-sync: unchanged, changed and manual refresh');
