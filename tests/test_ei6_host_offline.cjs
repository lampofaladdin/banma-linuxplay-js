// Run with Node. The host sees only mock devices, timers, files and processes.
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const source = fs.readFileSync(__dirname + '/../ei6/linuxplay/host_er6.js', 'utf8');
const engine = new EventEmitter();
const sent = [], timers = [], actions = [];
engine.send = msg => sent.push(msg);
const mockFS = {
  existsSync() { return false; }, readdirSync() { return []; },
  mkdirSync() {},
  readFileSync(path) {
    if (!path.endsWith('touch_cal.json')) throw Error('Unexpected file');
    return JSON.stringify({minX:64,maxX:753,minY:58,maxY:596});
  }
};
const inputs = [10942,10941].map((pid,i) =>
  'Sink Input #' + (74+i) + '\n  Mute: yes\n  Properties:\n    application.process.id = "' + pid + '"\n').join('');
const mockChildren = {
  execFileSync() { return ''; },
  fork: () => engine,
  spawn: () => {
    const stdin = new EventEmitter();
    stdin.writable = true;
    stdin.write = () => true;
    return Object.assign(new EventEmitter(), {pid:10941, stdin});
  },
  exec(cmd, opts, cb) {
    if (cmd === 'pactl list sink-inputs') return cb(null, inputs);
    actions.push(cmd);
    cb(null, '');
  }
};
const httpStub = { createServer() { return { on() {}, listen() {}, close() {} }; } };
const ctx = vm.createContext({
  Buffer, console:{log(){},error(){}},
  process:{argv:['node','host','mock-phone','mock-ap'],env:{ER6_CHANNEL:'149'},on(){}},
  require(name) {
    if (name === 'node:fs') return mockFS;
    if (name === 'node:child_process') return mockChildren;
    if (name === 'node:http') return httpStub;
    throw Error('Unexpected import: ' + name);
  },
  setTimeout(){}, clearInterval(){},
  setInterval(fn,ms){timers.push({fn,ms});return {unref(){return this;}};}
});
function check(name,fn) {
  try {fn();console.log('PASS',name);}
  catch(e){console.error('FAIL',name,e.message);process.exitCode=1;}
}
const run = code => vm.runInContext(code,ctx,{timeout:1000});
run(source);
check('portrait and channel',()=>{
  const s=sent[0].settings;
  assert.deepEqual([s.width,s.height,s.channel],[960,1280,149]);
});
for(const [x,y,target] of [[64,58,0],[408.5,327,0.5],[753,596,1]]) {
  check('saved calibration at '+x+','+y,()=>{
    run('curX='+x+';curY='+y+';touching=true;sendTouch()');
    const msg=sent[sent.length-1];
    assert.deepEqual([msg.command,msg.x,msg.y],['touch',target,target]);
  });
}
check('touch follows the primary slot and sends a release on dropped events',()=>{
  sent.length = 0;
  run(`
    lastSent = '';
    handleTouchEvent(3, 47, 0);
    handleTouchEvent(3, 57, 12);
    handleTouchEvent(3, 53, 64);
    handleTouchEvent(3, 54, 58);
    handleTouchEvent(3, 47, 1);
    handleTouchEvent(3, 57, 13);
    handleTouchEvent(3, 53, 753);
    handleTouchEvent(3, 54, 596);
    handleTouchEvent(0, 2, 0);
  `);
  assert.equal(sent.length,0);
  run('handleTouchEvent(0, 0, 0); sendTouch()');
  assert.deepEqual([sent[0].x,sent[0].y,sent[0].down],[0,0,true]);
  run('handleTouchEvent(0, 3, 0); handleTouchEvent(3, 57, 13); handleTouchEvent(0, 0, 0); sendTouch()');
  assert.deepEqual(sent.map(msg=>msg.down),[true,false]);
});
check('identify only own muted stream using actual PulseAudio field',()=>{
  engine.emit('message',{type:'audio-config',id:2,opts:{
    media:true, codec:'aac-lc', clockRate:48000, channels:2,
  }});
  engine.emit('message',{type:'audio-active',id:2,active:true});
  engine.emit('message',{type:'audio',id:2,data:Buffer.from([1])});
  for(const timer of timers.filter(t=>t.ms===3000)) timer.fn();
  assert.deepEqual(actions,['pactl set-sink-input-mute 75 0']);
});
check('do not override a later user mute',()=>{
  for(const timer of timers.filter(t=>t.ms===3000)) timer.fn();
  assert.equal(actions.length,1);
});
