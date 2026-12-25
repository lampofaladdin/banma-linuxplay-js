const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');

function launcher() {
  const children = [], signals = new EventEmitter();
  const timers = new Set(), intervals = new Set();
  const queued = [];
  signals.exit = code => { throw Error('EXIT ' + code); };
  vm.runInNewContext(fs.readFileSync(__dirname + '/../er6/linuxplay/daily-er6.js', 'utf8'), {
    Buffer, console, process: signals,
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    setInterval(fn) { intervals.add(fn); return fn; },
    clearInterval(fn) { intervals.delete(fn); },
    require(name) {
      if (name === 'node:fs') return {
        constants: { O_RDONLY: 0, O_NONBLOCK: 2048 },
        openSync: () => 7,
        closeSync: () => {},
        readSync(_fd, buf) {
          if (!queued.length) { const e = new Error('again'); e.code = 'EAGAIN'; throw e; }
          const d = queued.shift();
          d.copy(buf, 0, 0, d.length);
          return d.length;
        },
      };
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
  const key = value => {
    const b = Buffer.alloc(16);
    b.writeUInt16LE(1, 8); b.writeUInt16LE(139, 10); b.writeInt32LE(value, 12);
    queued.push(b.subarray(0, 3), b.subarray(3));
    for (const fn of [...intervals]) fn();
  };
  return { children, signals, key, advance() { for (const fn of [...timers]) { timers.delete(fn); fn(); } } };
}

test('one retry after disconnect, idle afterwards; MENU can explicitly reconnect', () => {
  const s = launcher();
  s.children[0].emit('close', 75);
  s.children[1].emit('close', 75);
  assert.equal(s.children.length, 2);
  s.key(1); s.key(0); s.advance();
  assert.equal(s.children.length, 2);
  s.key(1); s.advance(); s.key(0);
  assert.equal(s.children.length, 3);
});

test('no retry on initial failure, deliberate exit or failed factory restoration', () => {
  for (const result of [0, 1, 2]) {
    const s = launcher();
    s.key(1); s.children[0].emit('close', result); s.advance();
    assert.equal(s.children.length, 1);
  }
});

test('service stop waits for shell cleanup and suppresses a pending reconnect', () => {
  const s = launcher();
  s.signals.emit('SIGTERM');
  assert.equal(s.children[0].signal, 'SIGTERM');
  assert.throws(() => s.children[0].emit('close', 75), /EXIT 0/);
  assert.equal(s.children.length, 1);
});
