// Daily launcher. The session script owns Bluetooth, locking and factory restoration.
// HOME/MENU 键不再参与 CarPlay 启动/切换; 切换只使用屏幕悬浮按钮。
const { spawn } = require('node:child_process');

let session = null;
let stopping = false;

function startSession(retriesLeft) {
  if (session || stopping) return;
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
    else console.log('[daily] idle; session exit:', code);
  });
}

function stop() {
  stopping = true;
  if (session) session.kill('SIGTERM'); // let the shell restore its own resources
  else process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
startSession(1);
