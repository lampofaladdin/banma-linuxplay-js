// Offline tests for ER6 telephony/opus downlink, mic uplink, audio focus & cleanup.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(__dirname + '/../ei6/linuxplay/host_er6.js', 'utf8');

const httpStub = { createServer() { return { on() {}, listen() {}, close() {} }; } };
function setup(args = [], env = {}) {
  const engine = new EventEmitter();
  const messages = [], processes = [], timers = [], execs = [];
  const signals = new Map();
  let now = 10000;
  engine.exitCode = null; engine.signalCode = null; engine.connected = true;
  engine.send = msg => messages.push(msg);
  engine.kill = () => { engine.killed = true; };
  const childProcess = {
    execFileSync() { return ''; },
    fork: () => engine,
    spawn(name, options = []) {
      const proc = new EventEmitter();
      Object.assign(proc, { pid: 100 + processes.length, exitCode: null, signalCode: null,
        killed: false, name, options, writes: [], accept: true, stderr: new EventEmitter(),
        stdin: new EventEmitter(), stdout: new EventEmitter() });
      proc.stdin.writable = true;
      proc.stdin.write = (data, cb) => { proc.writes.push(Buffer.from(data)); cb?.(); return proc.accept; };
      proc.stdin.end = () => { proc.stdin.writable = false; };
      proc.kill = () => { proc.killed = true; proc.stdin.writable = false; };
      processes.push(proc);
      return proc;
    },
    exec(cmd, _opts, cb) {
      execs.push(cmd);
      if (cmd.includes('pactl list source-outputs')) {
        cb(null, 'Source Output #22\n\tMute: no\n\t\tconnection_id = "VR:MIC-35"\n\tapplication.name = "PAL PulseAudio Context In"\n');
      } else cb(null, '');
    },
  };
  class MockDate extends Date { static now() { return now; } }
  const fakeFs = {
    mkdirSync() {}, openSync() { throw Error('no device'); },
    readFileSync(name) { if (name.startsWith('/proc/')) return '100 (mock) S 1'; throw Error('No mock file'); },
    // 车机上 aec_helper 二进制已安装; 是否启用由 ER6_AEC 决定
    existsSync(name) { return name === '/data/linuxplay/aec_helper'; },
  };
  const run = (code) => vm.runInContext(code, ctx, { timeout: 1000 });
  const ctx = vm.createContext({
    Buffer, Date: MockDate, console: { log() {}, error() {} },
    process: { argv: ['node', 'host', 'MOCK', 'MOCK', '', ...args],
      env: { ER6_CHANNEL: '149', ER6_WIRELESS_MODE: 'hotspot', ER6_AUDIO_DELAY_MS: '0', ER6_FRAME_PACE: '0', ...env },
      on(signal, handler) { signals.set(signal, handler); },
      exit(code) { throw Error('EXIT ' + code); } },
    require(name) {
      if (name === 'node:child_process') return childProcess;
      if (name === 'node:fs') return fakeFs;
    if (name === 'node:http') return httpStub;
      throw Error('Unexpected module ' + name);
    },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    setInterval(fn, ms) { timers.push({ fn, ms }); return { unref() { return this; } }; },
    clearTimeout() {}, clearInterval() {},
  });
  run(source);
  return {
    engine, messages, processes, timers, execs, run, signals,
    forward: msg => engine.emit('message', msg),
    advance: ms => { now += ms; },
    audio: () => processes.filter(p => p.options.includes('alsasink')),
    opus: () => processes.filter(p => Array.isArray(p.options) && p.options.some(o => String(o).includes('aplay'))),
    parec: () => processes.filter(p => p.name === 'parecord'),
    enc: () => processes.filter(p => p.name === '/data/linuxplay/opus_helper'),
    aec: () => processes.filter(p => p.name === '/data/linuxplay/aec_helper'),
    play: () => processes.filter(p => p.name === 'aplay'),
  };
}

const media = { media: true, codec: 'aac-lc', clockRate: 48000, channels: 2 };
const tele = { media: false, codec: 'opus', payloadType: 100, clockRate: 48000, channels: 1, latencyMs: 80, realtime: true };
const nav = { media: false, codec: 'opus', payloadType: 101, clockRate: 48000, channels: 1, latencyMs: 80, realtime: true };
const micOpts = { codec: 'opus', payloadType: 100, sampleRate: 48000, channels: 1, bitrate: 96000, frameMs: 20, port: 59266, phone: '192.168.144.125' };

test('telephony opus stream uses aplay decoder pipeline, not media pipeline', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 30, opts: tele });
  svc.forward({ type: 'audio', id: 30, data: Buffer.from([1, 2, 3]) });
  assert.equal(svc.audio().length, 0);
  const op = svc.opus();
  assert.equal(op.length, 1);
  assert.equal(op[0].writes.length, 1);
  assert.equal(op[0].writes[0].readUInt32BE(0), 3);
  assert.deepEqual([...op[0].writes[0].subarray(4)], [1, 2, 3]);
});

test('navigation opus (type 101) does not suspend music', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  svc.forward({ type: 'audio', id: 1, data: Buffer.from([0x11]) });
  svc.forward({ type: 'audio-config', id: 8, opts: nav });
  svc.forward({ type: 'audio', id: 8, data: Buffer.from([9]) });
  assert.equal(svc.run('callActive'), false);
  assert.equal(svc.audio()[0].killed, false);
  assert.equal(svc.opus().length, 1);
});

test('call suspends music, ignores late media, resumes music after call ends', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  svc.forward({ type: 'audio', id: 1, data: Buffer.from([0x11]) });
  const music = svc.audio()[0];
  // incoming call: telephony stream setup
  svc.forward({ type: 'audio-config', id: 30, opts: tele });
  assert.equal(svc.run('callActive'), true);
  assert.equal(svc.run('prevMediaPlaying'), true);
  assert.equal(music.killed, true);
  // late media packet must not reach a player while in call
  svc.forward({ type: 'audio-active', id: 1, active: false });
  svc.forward({ type: 'audio', id: 1, data: Buffer.from([0x12]) });
  assert.equal(svc.audio().length, 1);
  // call audio flows
  svc.forward({ type: 'audio', id: 30, data: Buffer.from([7]) });
  assert.equal(svc.opus().length, 1);
  // hang up: telephony closed, media session returns
  svc.forward({ type: 'audio-close', id: 30 });
  assert.equal(svc.run('callActive'), false);
  svc.advance(700);
  svc.forward({ type: 'audio-config', id: 31, opts: media });
  svc.forward({ type: 'audio-active', id: 31, active: true });
  svc.forward({ type: 'audio', id: 31, data: Buffer.from([0x21]) });
  const players = svc.audio();
  assert.equal(players.length, 2);
  assert.equal(players[1].writes.length, 1);
  assert.equal(players[1].writes[0].at(-1), 0x21);
});

test('music does not resume after call if it was not playing before', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 30, opts: tele });
  svc.forward({ type: 'audio', id: 30, data: Buffer.from([7]) });
  assert.equal(svc.run('prevMediaPlaying'), false);
  svc.forward({ type: 'audio-close', id: 30 });
  assert.equal(svc.run('callActive'), false);
  // no media session returns -> no music pipeline
  assert.equal(svc.audio().length, 0);
});

test('call telephony stream deactivated/closed stops opus pipeline and ignores late packets', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 30, opts: tele });
  svc.forward({ type: 'audio', id: 30, data: Buffer.from([1]) });
  const op = svc.opus()[0];
  svc.forward({ type: 'audio-close', id: 30 });
  assert.equal(op.killed, true);
  svc.forward({ type: 'audio', id: 30, data: Buffer.from([2]) });
  assert.equal(svc.opus().length, 1);
  svc.forward({ type: 'audio-active', id: 30, active: false });
  assert.equal(svc.run('activeOpusId'), null);
});

test('mic-open starts parecord with connection_id and opus encoder, forwards encoded packets', () => {
  const svc = setup();
  svc.forward({ type: 'mic-open', id: 25, opts: micOpts });
  // discoverMicCid is async via exec callback (sync in mock) -> parecord/enc spawned immediately
  const parec = svc.parec()[0];
  const enc = svc.enc()[0];
  assert.ok(parec && enc);
  assert.ok(parec.options.includes('--device=alsa_input.multicapture'));
  assert.deepEqual([...enc.options], ['encode', '48000', '96000', '20']);
  // feed 20ms of 4ch PCM (960 frames * 8 bytes)
  const pcm = Buffer.alloc(960 * 8, 0);
  for (let i = 0; i < 960; i++) pcm.writeInt16LE(1000, i * 8);
  parec.stdout.emit('data', pcm);
  // one 20ms frame (1920 bytes) written to encoder
  assert.equal(enc.writes.length, 1);
  assert.equal(enc.writes[0].length, 960 * 2);
  // encoder emits length-prefixed opus frame
  const pkt = Buffer.from([0xaa, 0xbb, 0xcc]);
  const hdr = Buffer.alloc(4); hdr.writeUInt32BE(pkt.length, 0);
  enc.stdout.emit('data', Buffer.concat([hdr, pkt]));
  const sent = svc.messages.filter(m => m.command === 'mic');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 25);
  assert.equal(sent[0].samples, 960);
  assert.deepEqual([...sent[0].data], [0xaa, 0xbb, 0xcc]);
});

test('mic-open at 24kHz downsamples 48k 4ch capture to 24k mono frames', () => {
  const svc = setup();
  svc.forward({ type: 'mic-open', id: 26, opts: { ...micOpts, sampleRate: 24000, bitrate: 48000 } });
  const parec = svc.parec()[0];
  const enc = svc.enc()[0];
  // 20ms @24k = 480 samples; need 960 frames of 4ch input (each output sample averages 2 input frames)
  const pcm = Buffer.alloc(960 * 8, 0);
  for (let i = 0; i < 960; i++) pcm.writeInt16LE(2000, i * 8);
  parec.stdout.emit('data', pcm);
  assert.equal(enc.writes.length, 1);
  assert.equal(enc.writes[0].length, 480 * 2);
});

test('mic-close kills parecord and encoder and stops sending', () => {
  const svc = setup();
  svc.forward({ type: 'mic-open', id: 27, opts: micOpts });
  const parec = svc.parec()[0], enc = svc.enc()[0];
  svc.forward({ type: 'mic-close', id: 27 });
  assert.equal(parec.killed, true);
  assert.equal(enc.killed, true);
  assert.equal(svc.run('mics.size'), 0);
});

test('engine stop cleans up mic and opus children', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 30, opts: tele });
  svc.forward({ type: 'audio', id: 30, data: Buffer.from([1]) });
  svc.forward({ type: 'mic-open', id: 25, opts: micOpts });
  const op = svc.opus()[0], parec = svc.parec()[0], enc = svc.enc()[0];
  svc.signals.get('SIGTERM')();
  svc.advance(900);
  const fallback = svc.timers.slice(-40).find(t => t.ms > 0 && t.ms < 1000);
  assert.throws(fallback.fn, /EXIT 1/);
  assert.equal(op.killed, true);
  assert.equal(parec.killed, true);
  assert.equal(enc.killed, true);
});

test('steering media keys send CarPlay media HID commands', () => {
  const svc = setup();
  // key down prev -> index 5; key up ignored; repeat ignored
  svc.run('handleKeyEvent(1, 402, 1); handleKeyEvent(1, 402, 0); handleKeyEvent(1, 402, 2)');
  svc.run('handleKeyEvent(1, 403, 1); handleKeyEvent(1, 403, 0)');
  svc.run('handleKeyEvent(1, 164, 1)');
  const media = svc.messages.filter(m => m.command === 'media').map(m => m.index);
  assert.deepEqual(media, [5, 4, 3]);
});

test('phone key (169): Hook Switch when idle, Drop while call active', () => {
  const svc = setup();
  svc.run('handleKeyEvent(1, 169, 1); handleKeyEvent(1, 169, 0); handleKeyEvent(1, 169, 2)');
  svc.forward({ type: 'audio-config', id: 30, opts: tele });
  svc.run('handleKeyEvent(1, 169, 1); handleKeyEvent(1, 169, 0)');
  svc.forward({ type: 'audio-close', id: 30 });
  svc.run('handleKeyEvent(1, 169, 1)');
  const tel = svc.messages.filter(m => m.command === 'telephony').map(m => m.index);
  assert.deepEqual(tel, [1, 3, 1]);
});

// ---- AEC (echo cancellation) path: ER6_AEC=1 with aec_helper present ----
test('aec mode spawns helper+aplay and frames tele downlink with type=1 header', () => {
  const svc = setup([], { ER6_AEC: '1' });
  svc.forward({ type: 'audio-config', id: 40, opts: tele });
  svc.forward({ type: 'audio', id: 40, data: Buffer.from([0x11, 0x22, 0x33]) });
  const aec = svc.aec()[0];
  assert.ok(aec, 'aec_helper must be spawned when ER6_AEC=1');
  assert.deepEqual([...aec.options], ['300', '0', '150']);   // filter_ms, far_delay, play_gain
  assert.ok(svc.play().length, 'aplay for downlink playback must be spawned');
  const first = aec.writes[0];
  assert.equal(first[0], 1);                                 // type=1 (call downlink)
  assert.equal(first.readUInt32BE(1), 3);                    // payload length
  assert.deepEqual([...first.subarray(5)], [0x11, 0x22, 0x33]);
});

test('aec mode marks navigation (type 101) downlink frame with type=3, no gain applied by helper', () => {
  const svc = setup([], { ER6_AEC: '1' });
  svc.forward({ type: 'audio-config', id: 41, opts: nav });
  svc.forward({ type: 'audio', id: 41, data: Buffer.from([0xab, 0xcd]) });
  const aec = svc.aec()[0];
  assert.equal(aec.writes[0][0], 3);                         // type=3 (nav, helper leaves it unity)
});

test('aec mode feeds mic as type=2 frames and encoder consumes the residual type=2 frame', () => {
  const svc = setup([], { ER6_AEC: '1' });
  svc.forward({ type: 'audio-config', id: 42, opts: tele });
  svc.forward({ type: 'audio', id: 42, data: Buffer.from([9]) });   // start helper (opusProc)
  svc.forward({ type: 'mic-open', id: 43, opts: micOpts });
  const aec = svc.aec()[0], enc = svc.enc()[0];
  // 20ms of 4ch 48k (960 frames × 8B) -> 960 mono samples = 1920B -> one AEC_FRAME_BYTES type=2 write
  const pcm = Buffer.alloc(960 * 8, 0);
  for (let i = 0; i < 960; i++) pcm.writeInt16LE(1000, i * 8);
  svc.parec()[0].stdout.emit('data', pcm);
  const micFrame = aec.writes.find(w => w[0] === 2);
  assert.ok(micFrame, 'mic must be sent to helper as a type=2 frame');
  assert.equal(micFrame.readUInt32BE(1), 1920);
  // helper returns a residual type=2 frame (960 samples) -> HPF/rate -> AGC -> encoder
  const residual = Buffer.alloc(1920, 0);
  for (let i = 0; i < 960; i++) residual.writeInt16LE(500, i * 2);
  aec.stdout.emit('data', Buffer.concat([Buffer.from([2]), (() => { const l = Buffer.alloc(4); l.writeUInt32BE(1920, 0); return l; })(), residual]));
  assert.equal(enc.writes.length, 1);
  assert.equal(enc.writes[0].length, 1920);
});

test('aec mode close kills helper and aplay alongside mic/opus children', () => {
  const svc = setup([], { ER6_AEC: '1' });
  svc.forward({ type: 'audio-config', id: 44, opts: tele });
  svc.forward({ type: 'audio', id: 44, data: Buffer.from([1]) });
  svc.forward({ type: 'mic-open', id: 45, opts: micOpts });
  const aec = svc.aec()[0], play = svc.play()[0];
  svc.forward({ type: 'audio-close', id: 44 });
  assert.equal(aec.killed, true);
  assert.equal(play.killed, true);
});

