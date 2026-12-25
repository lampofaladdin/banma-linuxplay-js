// Simulate engine IPC and GStreamer pipes without touching devices or sockets.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const source = fs.readFileSync(__dirname + '/../ei6/linuxplay/host_er6.js', 'utf8');

const httpStub = { createServer() { return { on() {}, listen() {}, close() {} }; } };
function setup(args = [], env = {}, options = {}) {
  const engine = new EventEmitter();
  const messages = [], processes = [], timers = [];
  const signals = new Map();
  let now = 10000;
  engine.exitCode = null;
  engine.signalCode = null;
  engine.connected = true;
  engine.send = msg => messages.push(msg);
  engine.kill = () => { engine.killed = true; };
  const childProcess = {
    execFileSync(cmd) {
      if (options.eqUnavailable && cmd === 'gst-inspect-1.0') throw Error('missing plugin');
      return '';
    },
    fork: () => engine,
    spawn(_name, options) {
      const proc = new EventEmitter();
      Object.assign(proc, { pid: 100 + processes.length, exitCode: null,
        signalCode: null, killed: false, options, writes: [], accept: true,
        stderr: new EventEmitter(), stdin: new EventEmitter() });
      proc.stdin.writable = true;
      proc.stdin.write = (data, cb) => {
        proc.writes.push(Buffer.from(data));
        cb?.();
        return proc.accept;
      };
      proc.stdin.end = () => { proc.stdin.writable = false; };
      proc.kill = () => { proc.killed = true; proc.stdin.writable = false; };
      processes.push(proc);
      return proc;
    },
    exec(_cmd, _opts, cb) { cb(null, ''); },
  };
  class MockDate extends Date { static now() { return now; } }
  const fakeFs = {
    existsSync() { return false; }, readdirSync() { return []; },
    mkdirSync(){}, openSync(){ throw Error('no device'); },
    readFileSync(name) {
      if (name.startsWith('/proc/')) return '100 (mock) S 1';
      throw Error('No mock file');
    }
  };
  const run = (code) => vm.runInContext(code, ctx, { timeout: 1000 });
  const ctx = vm.createContext({
    Buffer, Date: MockDate, console: { log(){}, error(){} },
    process: { argv: ['node', 'host', 'MOCK', 'MOCK', '', ...args],
      env: { ER6_CHANNEL: '149', ER6_WIRELESS_MODE: 'hotspot', ER6_AUDIO_DELAY_MS: '0', ER6_FRAME_PACE: '0', ...env },
      on(signal, handler){ signals.set(signal, handler); },
      exit(code){ throw Error('EXIT ' + code); } },
    require(name) {
      if (name === 'node:child_process') return childProcess;
      if (name === 'node:fs') return fakeFs;
    if (name === 'node:http') return httpStub;
      throw Error('Unexpected module ' + name);
    },
    setTimeout(fn, ms){ timers.push({ fn, ms }); return timers.length; },
    setInterval(fn, ms){ timers.push({ fn, ms }); return { unref(){ return this; } }; },
    clearTimeout(){}, clearInterval(){},
  });
  run(source);
  return { engine, messages, processes, timers, run, signals, forward: msg => engine.emit('message', msg),
    advance: ms => { now += ms; },
    audio: () => processes.filter(p => p.options.includes('alsasink')),
    video: () => processes.filter(p => p.options.includes('waylandsink')) };
}

const media = { media: true, codec: 'aac-lc', clockRate: 48000, channels: 2 };
const configuration = Buffer.from('0164001fffe10002676401000268ee', 'hex');
const payload = Buffer.from('000000026588', 'hex');
function packet(fixture, id, byte) {
  fixture.forward({ type: 'audio', id, data: Buffer.from([byte]) });
}
function audioBytes(fixture) {
  return fixture.audio().flatMap(p => p.writes).map(b => b.at(-1));
}
function frame(fixture, id) {
  fixture.forward({ type: 'video-frame', frameId: id, generation: 1, data: payload });
}

function finishEngine(fixture, code = 0) {
  fixture.engine.exitCode = code;
  fixture.engine.emit('exit', code, null);
  fixture.timers.at(-1).fn();
}

test('daily mode waits for a matching frame and has no drive time limit', () => {
  const svc = setup(['0'], { ER6_DAILY: '1', ER6_FIRST_FRAME_WAIT: '60' });
  svc.forward({ type: 'video-config', generation: 1, data: configuration });
  svc.timers.find(t => t.ms === 2000).fn();
  assert.equal(svc.video().length, 0);
  assert.ok(svc.timers.some(t => t.ms === 60000));
  assert.ok(!svc.timers.some(t => t.ms === 0 || t.ms === 3600000));
  frame(svc, 1);
  for (const t of svc.timers.filter(t => t.ms === 150)) t.fn();
  assert.equal(svc.video().length, 1);
  svc.engine.exitCode = 0;
  assert.throws(() => svc.engine.emit('exit', 0, null), /EXIT 75/);
});

test('return to car switches to factory without stopping the CarPlay session', () => {
  const svc = setup(['0'], { ER6_DAILY: '1' });
  svc.forward({ type: 'show-settings' });
  assert.equal(svc.run('viewMode'), 'factory');
  assert.equal(svc.messages.some(m => m.command === 'stop'), false);
  assert.notEqual(svc.engine.killed, true);
});

test('successful wide profile still available alongside portrait default', () => {
  const svc = setup(['3600', '1920', '720']);
  const { width, height, channel, wirelessMode } = svc.messages[0].settings;
  assert.deepEqual([width, height, channel, wirelessMode], [1920, 720, 149, 'hotspot']);
});

test('waiting for a missing first frame stops the engine with an error', () => {
  const svc = setup();
  svc.timers.find(t => t.ms === 90000).fn();
  assert.equal(svc.messages.at(-1).command, 'stop');
  assert.notEqual(svc.engine.killed, true);
  assert.throws(() => finishEngine(svc), /EXIT 1/);
});

test('successful test session still stops cleanly at its time limit', () => {
  const svc = setup(['3600']);
  svc.forward({ type: 'video-config', generation: 1, data: configuration });
  frame(svc, 1);
  for (const timer of svc.timers.filter(t => t.ms === 150)) timer.fn();
  assert.doesNotThrow(svc.timers.find(t => t.ms === 90000).fn);
  svc.timers.find(t => t.ms === 3600000).fn();
  assert.equal(svc.messages.at(-1).command, 'stop');
  assert.notEqual(svc.engine.killed, true);
  assert.throws(() => finishEngine(svc), /EXIT 0/);
  assert.equal(svc.video()[0].killed, true);
});

test('a frame without matching config cannot satisfy the first-frame timer', () => {
  const svc = setup();
  frame(svc, 201);
  svc.forward({ type: 'video-config', generation: 2, data: configuration });
  frame(svc, 202);
  assert.equal(svc.run('connected'), false);
  for (const id of [201, 202]) {
    assert.ok(svc.messages.some(m => m.command === 'video-ack' && m.frameId === id));
  }
  svc.timers.find(t => t.ms === 90000).fn();
  assert.equal(svc.messages.at(-1).command, 'stop');
  assert.throws(() => finishEngine(svc), /EXIT 1/);
});

test('an unresponsive engine has a bounded shutdown fallback', () => {
  const svc = setup();
  const before = svc.timers.length;
  svc.signals.get('SIGTERM')();
  assert.equal(svc.messages.at(-1).command, 'stop');
  const fallback = svc.timers.slice(before).find(t => t.ms > 0 && t.ms < 1000);
  assert.ok(fallback);
  svc.advance(900);
  assert.throws(fallback.fn, /EXIT 1/);
  assert.equal(svc.engine.killed, true);
});

test('truncated codec configuration leaves the previous valid configuration intact', () => {
  const svc = setup();
  svc.forward({ type: 'video-config', data: configuration, generation: 1 });
  const original = svc.run('spsPps').toString('hex');
  svc.forward({ type: 'video-config', data: Buffer.from('0164001ffce1000467', 'hex'), generation: 2 });
  assert.equal(svc.run('spsPps').toString('hex'), original);
  assert.equal(svc.run('lengthSize'), 4);
});

test('new video config drops and acknowledges old-generation queued frames', () => {
  const svc = setup();
  svc.forward({ type: 'video-config', data: configuration, generation: 1 });
  const decoder = svc.video()[0];
  for (const timer of svc.timers.filter(t => t.ms === 150)) timer.fn();
  decoder.accept = false;
  frame(svc, 101);
  frame(svc, 102);
  assert.equal(svc.messages.some(m => m.frameId === 102), false);
  svc.forward({ type: 'video-config', data: configuration, generation: 2 });
  frame(svc, 103);
  assert.equal(svc.messages.some(m => m.frameId === 102), true);
  assert.equal(svc.messages.some(m => m.frameId === 103), true);
  assert.equal(svc.run('vq.length'), 0);
});

test('engine recover generation bump without new config is adopted on frame', () => {
  const svc = setup();
  svc.forward({ type: 'video-config', data: configuration, generation: 1 });
  for (const timer of svc.timers.filter(t => t.ms === 150)) timer.fn();
  const before = svc.video()[0].writes.length;
  // engine recover: generation 1 -> 2, no video-config re-sent
  svc.forward({ type: 'video-frame', frameId: 301, generation: 2, data: payload });
  assert.equal(svc.video()[0].writes.length, before + 1);
  assert.equal(svc.run('videoGen'), 2);
  assert.ok(svc.messages.some(m => m.command === 'video-ack' && m.frameId === 301));
});

test('a second audio config alone does not steal the active stream', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  packet(svc, 1, 0x11);
  svc.forward({ type: 'audio-config', id: 2, opts: media });
  packet(svc, 1, 0x12);
  assert.deepEqual(audioBytes(svc), [0x11, 0x12]);
});

test('inactive and closed audio streams never write to the player', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  packet(svc, 1, 0x21);
  svc.forward({ type: 'audio-active', id: 1, active: false });
  packet(svc, 1, 0x22);
  svc.forward({ type: 'audio-close', id: 1 });
  packet(svc, 1, 0x23);
  assert.deepEqual(audioBytes(svc), [0x21]);
});

test('unsupported stream does not take over the AAC pipeline', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  svc.forward({ type: 'audio-config', id: 2, opts: { ...media, codec: 'opus' } });
  svc.forward({ type: 'audio-active', id: 2, active: true });
  packet(svc, 2, 0x30);
  packet(svc, 1, 0x31);
  assert.deepEqual(audioBytes(svc), [0x31]);
});

test('an activated stream without packets does not silence current media', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  packet(svc, 1, 0x41);
  svc.forward({ type: 'audio-config', id: 2, opts: media });
  svc.forward({ type: 'audio-active', id: 2, active: true });
  packet(svc, 1, 0x42);
  svc.forward({ type: 'audio-close', id: 1 });
  packet(svc, 2, 0x43);
  assert.deepEqual(audioBytes(svc), [0x41, 0x42, 0x43]);
});

test('ongoing packets on another active stream recover from a silent selected stream', () => {
  const svc = setup();
  for (const id of [1, 2]) {
    svc.forward({ type: 'audio-config', id, opts: media });
    svc.forward({ type: 'audio-active', id, active: true });
    if (id === 1) packet(svc, 1, 0x51);
  }
  svc.advance(1000);
  packet(svc, 2, 0x52);
  assert.deepEqual(audioBytes(svc), [0x51, 0x52]);
});

test('an audio pipe at capacity does not accumulate writes', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  packet(svc, 1, 0x61);
  const player = svc.audio()[0];
  player.accept = false;
  packet(svc, 1, 0x62);
  packet(svc, 1, 0x63);
  assert.deepEqual(audioBytes(svc), [0x61, 0x62]);
  player.accept = true;
  player.stdin.emit('drain');
  packet(svc, 1, 0x64);
  assert.deepEqual(audioBytes(svc), [0x61, 0x62, 0x64]);
});

test('packets arriving after audio exit respect scheduled restart delay', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  packet(svc, 1, 0x71);
  const player = svc.audio()[0];
  player.exitCode = 1;
  player.emit('exit', 1, null);
  packet(svc, 1, 0x72);
  assert.equal(svc.audio().length, 1);
  svc.advance(600);
  svc.timers.find(t => t.ms === 600).fn();
  packet(svc, 1, 0x73);
  assert.equal(svc.audio().length, 2);
  assert.deepEqual(audioBytes(svc), [0x71, 0x73]);
});

test('repeated audio child failures stop retrying despite more packets', () => {
  const svc = setup();
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  packet(svc, 1, 0x74);
  for (let i = 0; i < 9; i++) {
    const player = svc.audio()[i];
    assert.ok(player);
    player.exitCode = 1;
    player.emit('exit', 1, null);
    svc.advance(600);
    svc.timers.filter(t => t.ms === 600)[i]?.fn();
    packet(svc, 1, 0x74);
  }
  assert.equal(svc.audio().length, 9);
});

test('a full decoder pipe does not receive more writes until drain', () => {
  const svc = setup();
  svc.forward({ type: 'video-config', generation: 1, data: configuration });
  const decoder = svc.video()[0];
  for (const timer of svc.timers.filter(t => t.ms === 150)) timer.fn();
  decoder.accept = false;
  frame(svc, 10);
  const blockedAfter = decoder.writes.length;
  frame(svc, 11);
  frame(svc, 12);
  assert.equal(decoder.writes.length, blockedAfter);
  decoder.accept = true;
  decoder.stdin.emit('drain');
  assert.equal(decoder.writes.length, blockedAfter + 2);
  assert.deepEqual(svc.messages.filter(m => m.command === 'video-ack').map(m => m.frameId), [10, 11, 12]);
});

test('replacement decoder respects backpressure from its initial codec header', () => {
  const svc = setup();
  svc.forward({ type: 'video-config', generation: 1, data: configuration });
  const old = svc.video()[0];
  const initialTimer = svc.timers.filter(t => t.ms === 150)[0];
  initialTimer?.fn();
  svc.advance(2000);
  old.exitCode = 1;
  old.emit('exit', 1, null);
  const replacement = svc.video()[1];
  assert.ok(replacement);
  replacement.accept = false;
  frame(svc, 21);
  const replacementTimer = svc.timers.filter(t => t.ms === 150)[1];
  replacementTimer?.fn();
  assert.equal(replacement.writes.length, 1);
  old.stdin.emit('drain');
  assert.equal(replacement.writes.length, 1);
  replacement.accept = true;
  replacement.stdin.emit('drain');
  assert.equal(replacement.writes.length, 2);
  assert.equal(replacement.writes[0].readUInt32BE(0), 1);
  assert.equal(replacement.writes[0][4] & 31, 7);
});


test('ei6 refuses a non-flat equalizer when the GStreamer plugin is unavailable', () => {
  const svc = setup([], { ER6_AUDIO_DELAY_MS: '0' }, { eqUnavailable: true });
  assert.equal(svc.run('applyEq("rock", null, "test")'), false);
  assert.equal(svc.run('eqActive()'), false);
  assert.equal(svc.run('buildAudioPipe()').includes('equalizer-10bands'), false);
});

test('ei6 audio delay changes keep queued AAC frames in arrival order', () => {
  const svc = setup([], { ER6_AUDIO_DELAY_MS: '100', ER6_AUDIO_PREWARM: '0' });
  svc.forward({ type: 'audio-config', id: 1, opts: media });
  svc.forward({ type: 'audio-active', id: 1, active: true });
  packet(svc, 1, 0x81);
  packet(svc, 1, 0x82);
  assert.equal(svc.run('audioDelayQ.length'), 2);
  assert.equal(svc.run('setAudioDelay(0, "test")'), true);
  assert.deepEqual(audioBytes(svc), [0x81, 0x82]);
  packet(svc, 1, 0x83);
  assert.deepEqual(audioBytes(svc), [0x81, 0x82, 0x83]);
});
