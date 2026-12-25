const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');

function launcher() {
  const children = [], signals = new EventEmitter();
  const timers = new Map();
  let now = 100000, nextTimer = 1;
  class MockDate extends Date { static now() { return now; } }
  signals.exit = code => { throw Error('EXIT ' + code); };
  const source = fs.readFileSync(__dirname + '/../ei6/linuxplay/daily-er6.js', 'utf8');
  vm.runInNewContext(source, {
    Buffer, Date: MockDate, console: { log() {}, error() {} }, process: signals,
    setTimeout(fn, ms) { const id = nextTimer++; timers.set(id, { fn, due: now + ms, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    require(name) {
      assert.equal(name, 'node:child_process');
      return { spawn(cmd, args) {
        assert.equal(cmd, '/bin/sh');
        assert.equal(args.join(' '), '/data/linuxplay/hotspot-full-er6.sh --daily');
        const child = new EventEmitter();
        child.kill = signal => { child.signal = signal; };
        children.push(child);
        return child;
      } };
    },
  });
  return {
    children, signals,
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.due <= now).sort((a, b) => a[1].due - b[1].due);
        if (!due.length) break;
        const [id, timer] = due[0]; timers.delete(id); timer.fn();
      }
    },
    pendingDelays() { return [...timers.values()].map(t => t.ms); },
  };
}

test('disconnect codes reconnect with exponential backoff and reset after a stable session', () => {
  const s = launcher();
  assert.equal(s.children.length, 1);
  s.children[0].emit('close', 75);
  assert.deepEqual(s.pendingDelays(), [2000]);
  s.advance(2000);
  assert.equal(s.children.length, 2);
  s.children[1].emit('close', 0);
  assert.deepEqual(s.pendingDelays(), [3000]);
  s.advance(3000);
  assert.equal(s.children.length, 3);
  // 稳定运行超过 60 秒后, 退避重置为 2 秒
  s.advance(61000);
  s.children[2].emit('close', 75);
  assert.deepEqual(s.pendingDelays(), [2000]);
  s.advance(2000);
  assert.equal(s.children.length, 4);
});

test('exit code 2 and early exit code 1 stay idle; long-lived code 1 retries', () => {
  let s = launcher();
  s.children[0].emit('close', 2);
  s.advance(60000);
  assert.equal(s.children.length, 1);

  s = launcher();
  s.advance(5000);
  s.children[0].emit('close', 1);
  s.advance(60000);
  assert.equal(s.children.length, 1);

  s = launcher();
  s.advance(25000);
  s.children[0].emit('close', 1);
  assert.deepEqual(s.pendingDelays(), [2000]);
  s.advance(2000);
  assert.equal(s.children.length, 2);
});

test('service stop forwards SIGTERM and suppresses a pending reconnect', () => {
  const s = launcher();
  s.signals.emit('SIGTERM');
  assert.equal(s.children[0].signal, 'SIGTERM');
  assert.throws(() => s.children[0].emit('close', 75), /EXIT 0/);

  const t = launcher();
  t.children[0].emit('close', 75);
  assert.deepEqual(t.pendingDelays(), [2000]);
  assert.throws(() => t.signals.emit('SIGTERM'), /EXIT 0/);
  t.advance(5000);
  assert.equal(t.children.length, 1);
});
