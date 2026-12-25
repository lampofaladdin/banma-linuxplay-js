// 荣威 i6 日常启动器。会话脚本负责蓝牙、独占锁和原厂状态恢复。
// i6 适配：会话退出后自动重拉，让 bt_agent/sdpd 保持在线，便于手机重新配对；
// ER6 原版退出后等待长按 MENU。
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const O_NONBLOCK = (fs.constants && fs.constants.O_NONBLOCK) || 2048;
const RESPAWN_DELAY_MS = 5000;
let session = null;
let stopping = false;
let keyTimer = null;
let keyTimerPoll = null;
let keyFd = null;
let respawnTimer = null;

function startSession(retriesLeft) {
  if (session || stopping) return;
  clearTimeout(keyTimer);
  keyTimer = null;
  clearTimeout(respawnTimer);
  respawnTimer = null;
  const proc = spawn('/bin/sh', ['/data/linuxplay/hotspot-full-er6.sh', '--daily'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  session = proc;
  proc.on('error', err => console.error('[daily] session:', err.message));
  proc.once('close', code => {
    session = null;
    if (stopping) { process.exit(0); return; }
    // 75 is emitted only for a previously connected session. Failed restoration
    // overrides it in the shell, so we never retry over a failed cleanup.
    if (code === 75 && retriesLeft > 0) startSession(retriesLeft - 1);
    else {
      // Keep the Bluetooth agent/SDP server resident: re-launch the session
      // shortly after any exit instead of idling until a MENU key press.
      console.log('[daily] session exit:', code, '; auto-respawn in', RESPAWN_DELAY_MS, 'ms');
      if (!respawnTimer) {
        respawnTimer = setTimeout(() => { respawnTimer = null; startSession(1); }, RESPAWN_DELAY_MS);
      }
    }
  });
}

function listenForManualStart() {
  if (stopping) return;
  // ER6 armv7 input_event: 16 bytes. Do not grab the native input device.
  // 非阻塞轮询(同 host_er6.js): Node 16 在阻塞 read 挂起时 process.exit() 不生效,
  // 会让 SIGTERM/stop 卡到 systemd TimeoutStopSec(150s) 才被 SIGKILL。
  let fd;
  try { fd = fs.openSync('/dev/input/event0', fs.constants.O_RDONLY | O_NONBLOCK); }
  catch (err) { console.error('[daily] MENU:', err.message); return; }
  keyFd = fd;
  let pending = Buffer.alloc(0);
  const buf = Buffer.alloc(16, 0);
  if (keyTimerPoll) clearInterval(keyTimerPoll);
  keyTimerPoll = setInterval(() => {
    if (stopping) return;
    for (;;) {
      let n = 0;
      try { n = fs.readSync(fd, buf, 0, 16, null); }
      catch (e) {
        if (e && (e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK')) break;
        clearInterval(keyTimerPoll); keyTimerPoll = null;
        try { fs.closeSync(fd); } catch (e2) {}
        keyFd = null;
        setTimeout(listenForManualStart, 5000);
        return;
      }
      if (!n) break;
      pending = Buffer.concat([pending, buf.subarray(0, n)]);
      while (pending.length >= 16) {
        const event = pending.subarray(0, 16);
        pending = pending.subarray(16);
        if (event.readUInt16LE(8) !== 1 || event.readUInt16LE(10) !== 139) continue;
        const value = event.readInt32LE(12);
        if (value === 0) { clearTimeout(keyTimer); keyTimer = null; }
        if (value === 1 && !session && !keyTimer) {
          keyTimer = setTimeout(() => { keyTimer = null; startSession(1); }, 2000);
        }
      }
      if (n < 16) continue;   // 继续读到 EAGAIN，拼出完整 16B 事件
    }
  }, 50);
}

function stop() {
  stopping = true;
  clearTimeout(keyTimer);
  keyTimer = null;
  clearTimeout(respawnTimer);
  respawnTimer = null;
  if (keyTimerPoll) { clearInterval(keyTimerPoll); keyTimerPoll = null; }
  if (keyFd !== null) { try { fs.closeSync(keyFd); } catch (e) {} keyFd = null; }
  if (session) session.kill('SIGTERM'); // let the shell restore its own resources
  else process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
startSession(1);
listenForManualStart();
