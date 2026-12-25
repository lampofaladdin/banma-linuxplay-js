// Daily launcher. The session script owns Bluetooth, locking and factory restoration.
// HOME/MENU 键不再参与 CarPlay 启动/切换; 切换只使用屏幕悬浮按钮。
const { spawn } = require('node:child_process');

let session = null;
let stopping = false;
let retryTimer = null;
let retryDelay = 2000;

function startSession() {
  if (session || stopping) return;
  const startedAt = Date.now();
  const proc = spawn('/bin/sh', ['/data/linuxplay/hotspot-full-er6.sh', '--daily'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  session = proc;
  proc.on('error', err => console.error('[daily] session:', err.message));
  proc.once('close', code => {
    session = null;
    if (stopping) { process.exit(0); return; }
    if (code === 2) {
      console.error('[daily] restore failed (rc=2), staying idle to protect factory system');
      return;
    }
    const lived = Date.now() - startedAt;
    // 正常 CarPlay 断线(75/0)或运行一段时间后的 host 异常(1)自动重连;
    // 刚启动就失败(1)通常说明系统前提暂未就绪, 不无限刷会话, 等下次开机/服务重启。
    const retryable = code === 75 || code === 0 || (code === 1 && lived > 20000);
    if (!retryable) { console.log('[daily] idle; session exit:', code); return; }
    if (lived > 60000) retryDelay = 2000;   // 稳定会话后重置退避
    const delay = retryDelay;
    retryDelay = Math.min(15000, Math.round(retryDelay * 1.5));
    console.log('[daily] session exit', code, 'after', Math.round(lived / 1000) + 's; reconnect in', delay + 'ms');
    retryTimer = setTimeout(() => { retryTimer = null; if (!stopping) startSession(); }, delay);
  });
}

function stop() {
  stopping = true;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  if (session) session.kill('SIGTERM'); // let the shell restore its own resources
  else process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
startSession();
