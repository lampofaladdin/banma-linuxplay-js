// ctl-daemon.js — 荣威 eRX5 (ti_ip31) CarPlay 控制中心独立常驻守护 (127.0.0.1:17082)
// 独立于 host3/蓝牙栈之外：切到原车蓝牙后依然在线，随时支持一键切回 CarPlay。
// 零硬编码：蓝牙名/热点名/信道/已配对设备列表/目标手机全部实时探测。
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const { execSync, spawn } = require('node:child_process');

const PORT = parseInt(process.env.CTL_PORT || '17082', 10);
const HTML_PATH = '/data/linuxplay/carplay_control.html';
const CONF_PATH = '/data/linuxplay/config.env';
const AP_STATE = '/tmp/cp-ap-state.env';
const MODE_FILE = '/tmp/cp-mode';
const LOG_FILE = '/data/linuxplay/ctl-daemon.log';

function dlog(msg) {
  try { fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + msg + '\n'); } catch (e) {}
}

function slurp(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; }
}

function readEnvMap(p) {
  const out = {};
  for (const line of slurp(p).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const m = t.match(/^([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function setConfigKV(key, val) {
  const safe = String(val).replace(/'/g, '');
  let txt = slurp(CONF_PATH);
  const re = new RegExp('^\\s*#?\\s*' + key + '=.*$', 'm');
  if (re.test(txt)) txt = txt.replace(re, key + "='" + safe + "'");
  else txt += '\n' + key + "='" + safe + "'\n";
  const tmp = CONF_PATH + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, txt);
  fs.renameSync(tmp, CONF_PATH);
}

function httpGetLocal(port, path) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', timeout: 1000 }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve(body));
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve(''); });
    req.end();
  });
}

function runBg(cmd) {
  try {
    const p = spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: 'ignore' });
    p.unref();
  } catch (e) {
    dlog('runBg err: ' + e.message);
  }
}

function getPairedDevices() {
  const devs = [];
  const seen = new Set();
  const ad = slurp('/sys/class/bluetooth/hci0/address').replace(/[\s\r\n]/g, '').toUpperCase();
  const dirs = [];
  if (ad && fs.existsSync('/var/lib/bluetooth/' + ad)) dirs.push('/var/lib/bluetooth/' + ad);
  if (dirs.length === 0) {
    try {
      for (const e of fs.readdirSync('/var/lib/bluetooth')) {
        if (!e.startsWith('.')) dirs.push('/var/lib/bluetooth/' + e);
      }
    } catch (e) {}
  }
  for (const d of dirs) {
    const names = slurp(d + '/names');
    for (const line of names.split(/\r?\n/)) {
      const m = line.match(/^\s*([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\s+(.*)$/);
      if (!m) continue;
      const mac = m[1].toUpperCase();
      if (seen.has(mac)) continue;
      seen.add(mac);
      devs.push({ id: mac, name: (m[2] || '').trim() || mac });
    }
    // 补充仅有 linkkey 目录但暂无 names 的已配对设备
    try {
      for (const e of fs.readdirSync(d)) {
        if (/^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/.test(e)) {
          const mac = e.toUpperCase();
          if (seen.has(mac)) continue;
          if (fs.existsSync(d + '/' + e + '/info')) {
            seen.add(mac);
            devs.push({ id: mac, name: 'iPhone (' + mac.slice(-5) + ')' });
          }
        }
      }
    } catch (e) {}
  }
  return devs;
}

function detectMode() {
  const m = slurp(MODE_FILE).trim();
  if (m === 'oem_bt' || m === 'carplay' || m === 'switching') return m;
  try {
    const a = execSync('systemctl is-active bt.service', { timeout: 1200 }).toString().trim();
    if (a === 'active') return 'oem_bt';
  } catch (e) {}
  return 'carplay';
}

async function buildState() {
  const conf = readEnvMap(CONF_PATH);
  const ap = readEnvMap(AP_STATE);
  const mode = detectMode();
  const btName = conf.BT_NAME || 'Roewe eRX5';

  let host = null;
  if (mode === 'carplay') {
    const raw = await httpGetLocal(17081, '/status');
    try { host = JSON.parse(raw); } catch (e) {}
  }
  const connected = !!(host && host.connected);
  const visible = !!(host && host.visible);

  const devs = getPairedDevices();
  let targetMac = (host && host.targetMac) ? String(host.targetMac).toUpperCase() : (conf.IPHONE_MAC || '').toUpperCase();
  if (!targetMac && devs.length) targetMac = devs[devs.length - 1].id;
  const activeDev = devs.find(d => d.id === targetMac);
  const phoneName = activeDev ? activeDev.name : (targetMac || '');

  let hci = '';
  try { hci = execSync('hciconfig hci0', { timeout: 1200 }).toString(); } catch (e) {}
  const hciUp = /\bUP\b/.test(hci);
  const pairable = /\bISCAN\b/.test(hci);

  const btTag = mode === 'oem_bt' ? 'OEM BT'
    : mode === 'switching' ? '切换中'
    : hciUp ? 'hci0 UP' : '启动中';

  let authStep = connected ? 'connected' : ((host && host.authStep) ? host.authStep : 'idle');
  const wlanPaused = !!(host && host.wlanPaused);
  let stepTag = connected ? '已连接' : '待机';
  let btStatusText = mode === 'oem_bt' ? '原车蓝牙接管中'
    : mode === 'switching' ? '正在切换蓝牙模式...'
    : connected ? '已连接（蓝牙已按规范释放）'
    : pairable ? '可被发现 · 等待手机连接'
    : '自动寻呼手机中';

  if (mode === 'carplay' && !connected) {
    if (authStep === 'wifi_done_connecting') {
      stepTag = '连接中';
      btStatusText = '蓝牙与 5G 已就绪，正在打开 CarPlay...';
    } else if (authStep === 'bt_done_wait_wifi') {
      stepTag = '切 5GHz';
      btStatusText = '蓝牙认证完成，等待 5G 接入...';
    } else if (authStep === 'bt_connecting') {
      stepTag = '蓝牙认证';
      btStatusText = '正在进行蓝牙认证握手...';
    }
  }

  const wifiSsid = ap.CP_AP_SSID || '';
  const wifiChannel = ap.CP_AP_CH || '';
  const wifiTag = mode === 'oem_bt' ? '待机'
    : wlanPaused ? '已防干扰'
    : (wifiSsid && wifiChannel ? '5G READY' : '等待就绪');

  return {
    mode: mode === 'switching' ? 'carplay' : mode,
    switching: mode === 'switching',
    connected,
    visible,
    authStep,
    wlanPaused,
    btName,
    btStatusText,
    btTag,
    wifiSsid,
    wifiChannel,
    wifiTag,
    phoneName,
    activeDeviceId: targetMac,
    pairedDevices: devs,
    stepTag,
    pairable,
  };
}

async function handleAction(action, id) {
  dlog('ACTION=' + action + ' id=' + (id || ''));
  if (action === 'reconnect') {
    const raw = await httpGetLocal(17081, '/status');
    try {
      const st = JSON.parse(raw);
      if (st && st.connected) {
        await httpGetLocal(17081, '/show');
        return { ok: true, msg: 'shown' };
      }
    } catch (e) {}
    runBg("pkill -9 -f 'host3-ip31.js' 2>/dev/null || true; pkill -9 -f 'linux-platform.pl bluetooth' 2>/dev/null || true; pkill -9 -f 'engine/run.js' 2>/dev/null || true; sleep 1; sh /data/linuxplay/ap-no-internet.sh >/dev/null 2>&1 || true");
    return { ok: true, msg: 'reconnecting' };
  }
  if (action === 'switch_oem_bt') {
    runBg('sh /data/linuxplay/bt-switch.sh oem_bt');
    return { ok: true, msg: 'switching_oem_bt' };
  }
  if (action === 'switch_carplay') {
    runBg('sh /data/linuxplay/bt-switch.sh carplay');
    return { ok: true, msg: 'switching_carplay' };
  }
  if (action === 'start_pair') {
    try { execSync('hciconfig hci0 piscan', { timeout: 1500 }); } catch (e) {}
    setConfigKV('BT_PAIRABLE', '1');
    return { ok: true, pairable: true };
  }
  if (action === 'stop_pair') {
    try { execSync('hciconfig hci0 pscan', { timeout: 1500 }); } catch (e) {}
    setConfigKV('BT_PAIRABLE', '0');
    return { ok: true, pairable: false };
  }
  if (action === 'select_device' && /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/.test(id || '')) {
    const mac = id.toUpperCase();
    setConfigKV('IPHONE_MAC', mac);
    runBg("pkill -9 -f 'host3-ip31.js' 2>/dev/null || true; pkill -9 -f 'linux-platform.pl bluetooth' 2>/dev/null || true; pkill -9 -f 'engine/run.js' 2>/dev/null || true");
    return { ok: true, selected: mac };
  }
  if (action === 'delete_device' && /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/.test(id || '')) {
    const mac = id.toUpperCase();
    const ad = slurp('/sys/class/bluetooth/hci0/address').replace(/[\s\r\n]/g, '').toUpperCase();
    const dirs = [];
    if (ad && fs.existsSync('/var/lib/bluetooth/' + ad)) dirs.push('/var/lib/bluetooth/' + ad);
    if (dirs.length === 0) {
      try {
        for (const e of fs.readdirSync('/var/lib/bluetooth')) {
          if (!e.startsWith('.')) dirs.push('/var/lib/bluetooth/' + e);
        }
      } catch (e) {}
    }
    for (const d of dirs) {
      // 从 names 中移除该 MAC
      const namesPath = d + '/names';
      if (fs.existsSync(namesPath)) {
        const filtered = slurp(namesPath)
          .split(/\r?\n/)
          .filter(line => !line.trim().toUpperCase().startsWith(mac))
          .join('\n');
        try { fs.writeFileSync(namesPath, filtered ? filtered + '\n' : ''); } catch (e) {}
      }
      // 删除设备目录 (linkkey/info)
      const devDir = d + '/' + mac;
      if (fs.existsSync(devDir)) {
        try { fs.rmSync(devDir, { recursive: true, force: true }); } catch (e) {
          dlog('rm devDir err: ' + e.message);
        }
      }
      // 同步清理 linkkeys（如旧格式文件存在）
      const lkPath = d + '/linkkeys';
      if (fs.existsSync(lkPath)) {
        const lkFiltered = slurp(lkPath)
          .split(/\r?\n/)
          .filter(line => !line.trim().toUpperCase().startsWith(mac))
          .join('\n');
        try { fs.writeFileSync(lkPath, lkFiltered ? lkFiltered + '\n' : ''); } catch (e) {}
      }
    }
    // 如果删的是当前目标设备，自动切到剩余第一台（或清空）
    const conf = readEnvMap(CONF_PATH);
    const wasTarget = (conf.IPHONE_MAC || '').toUpperCase() === mac;
    if (wasTarget) {
      const remain = getPairedDevices();
      const nextMac = remain.length ? remain[0].id : '';
      setConfigKV('IPHONE_MAC', nextMac);
      runBg("pkill -9 -f 'host3-ip31.js' 2>/dev/null || true; pkill -9 -f 'linux-platform.pl bluetooth' 2>/dev/null || true; pkill -9 -f 'engine/run.js' 2>/dev/null || true");
    }
    dlog('deleted device ' + mac + ' wasTarget=' + wasTarget);
    return { ok: true, deleted: mac, wasTarget };
  }
  return { ok: false, err: 'unknown_action' };
}

const BRIDGE_JS = `<script>
(function(){
  function getJSON(url, cb) {
    var x = new XMLHttpRequest();
    x.open("GET", url, true);
    x.timeout = 2500;
    x.onreadystatechange = function() {
      if (x.readyState === 4 && x.status === 200) {
        try { cb(null, JSON.parse(x.responseText)); } catch (e) { cb(e); }
      }
    };
    x.onerror = function(){ cb(new Error("net")); };
    x.send();
  }
  function poll() {
    getJSON("/api/state?t=" + Date.now(), function(err, data) {
      if (!err && data && typeof window.renderState === "function") {
        window.renderState(data);
      }
    });
  }
  window.onCarPlayAction = function(action, payload) {
    var q = "/api/action?a=" + encodeURIComponent(action);
    if (payload && payload.id) q += "&id=" + encodeURIComponent(payload.id);
    getJSON(q, function() { setTimeout(poll, 450); });
  };
  poll();
  setInterval(poll, 1600);
})();
</script>`;

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', 'http://127.0.0.1:' + PORT);
    if (u.pathname === '/' || u.pathname === '/ui') {
      let html = slurp(HTML_PATH);
      if (html) html = html.replace(/<\/body>/i, BRIDGE_JS + '\n</body>');
      else html = '<html><body style="background:#000;color:#fff;font-size:32px;padding:40px;">CarPlay UI missing</body></html>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (u.pathname === '/api/state') {
      const st = await buildState();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(st));
      return;
    }
    if (u.pathname === '/api/action') {
      const out = await handleAction(u.searchParams.get('a') || '', u.searchParams.get('id') || '');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end('{"ok":true,"service":"ctl-daemon"}');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, err: e.message }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  dlog('ctl-daemon listening on 127.0.0.1:' + PORT);
});
