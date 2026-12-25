// host3-ip31.js (v3.4) — 荣威 eRX5 (ti_ip31) 无线 CarPlay 旗舰宿主
// v3.4 核心升级：
// 1. 接入原厂 AudioManager.SourceManager (KALAOK_ACC:MainAudio / primary_sound)：原生硬件 DSP 旋钮音量 + 自动静音/断开原车音乐/收音机/网络电台 + 彻底杜绝切歌抢歌
// 2. 内置纯 WASM libopus 编解码 (opusscript)：不改协议(100% 兼容 iOS 无线 CarPlay)，同时支持 AAC-LC 音乐 + OPUS 导航/Siri/电话下行 + OPUS 车机麦克风上行
// 3. 倒车/360 极速恢复（250ms 防抖 + 连续补发关键帧，仅压低音乐流至 50%，不影响通话与雷达声）
// 4. 底部 128px 空调条露底 + Y 轴触摸隔离 + 实体主页键 (code=139) 单向返回车机
'use strict';

const { fork, spawn, exec, execSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');

const DATA = '/data/carplay/data';
const AUTH = DATA + '/authentication';
fs.mkdirSync(AUTH, { recursive: true });
const SRC = '/data/carplay/app/resources/authentication';
for (const f of ['identity.pk8', 'certificate.p7b']) {
  try {
    if (fs.existsSync(SRC + '/' + f) && !fs.existsSync(AUTH + '/' + f)) {
      fs.copyFileSync(SRC + '/' + f, AUTH + '/' + f);
    }
  } catch (e) { console.log('[auth] fail', f, e.message); }
}

function loadEnvFile(p, out) {
  try {
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      let v = m[2];
      if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
      out[m[1]] = v;
    }
  } catch (e) {}
}
const CONF = {};
loadEnvFile('/data/linuxplay/config.env', CONF);
loadEnvFile('/tmp/cp-ap-state.env', CONF);

const MAC = process.argv[2] || process.env.IPHONE_MAC || CONF.IPHONE_MAC || '';
const MODE = process.argv[3] || 'hotspot';
const SECS = parseInt(process.argv[4] || '86400', 10);
const CP_SSID = process.env.CP_SSID || CONF.CP_AP_SSID || CONF.CP_SSID || '';
const CP_PASS = process.env.CP_PASS || CONF.CP_AP_PASS || CONF.CP_PASS || '';
const CP_AP_BSSID = process.env.CP_AP_BSSID || CONF.CP_AP_BSSID || '';
const CP_CHANNEL = parseInt(process.env.CHANNEL || CONF.CP_AP_CH || CONF.CHANNEL || '149', 10);
const CP_NET_IF = process.env.CP_NET_IF || CONF.CP_NET_IF || 'wlan0';

const CP_WIDTH = parseInt(process.env.CP_WIDTH || CONF.CP_WIDTH || '960', 10);
const CP_HEIGHT = parseInt(process.env.CP_HEIGHT || CONF.CP_HEIGHT || '1152', 10);
const CP_TOP = parseInt(process.env.CP_TOP || CONF.CP_TOP || '0', 10);
const CP_FPS = parseInt(process.env.CP_FPS || CONF.CP_FPS || '60', 10);
const USE_VIDEOCONVERT = (process.env.USE_VIDEOCONVERT || CONF.USE_VIDEOCONVERT || '0') === '1';
const AC_TAP_HIDE = (process.env.AC_TAP_HIDE || CONF.AC_TAP_HIDE || '1') === '1';
const AC_RETURN_SECS = parseInt(process.env.AC_RETURN_SECS || CONF.AC_RETURN_SECS || '5', 10);
let acAutoReturn = false;
let acReturnTimer = null;

function cancelAcAutoReturn() {
  acAutoReturn = false;
  if (acReturnTimer) { clearTimeout(acReturnTimer); acReturnTimer = null; }
}

function scheduleAcAutoReturn(reason) {
  if (!AC_RETURN_SECS || AC_RETURN_SECS <= 0) return;
  acAutoReturn = true;
  if (acReturnTimer) clearTimeout(acReturnTimer);
  acReturnTimer = setTimeout(() => {
    acReturnTimer = null;
    if (!acAutoReturn) return;
    acAutoReturn = false;
    if (inReverse || in360) { wasVisibleBeforeCamera = true; return; }
    if (sessionConnected && !visible) {
      console.log('[ac] idle ' + AC_RETURN_SECS + 's -> auto-return CarPlay (' + reason + ')');
      showCarPlay('ac-auto-return');
    }
  }, AC_RETURN_SECS * 1000);
}
const REVERSE_DUCK_PCT = parseInt(process.env.REVERSE_DUCK_PCT || CONF.REVERSE_DUCK_PCT || '50', 10);
const REVERSE_RAMP_MS = parseInt(process.env.REVERSE_RAMP_MS || CONF.REVERSE_RAMP_MS || '500', 10);
const MAX_CAR_VOL = parseInt(process.env.MAX_CAR_VOL || CONF.MAX_CAR_VOL || '30', 10);
const CTRL_PORT = parseInt(process.env.HOST_CTRL_PORT || '17081', 10);

function findInputDevice(namePattern, fallback) {
  try {
    const blocks = fs.readFileSync('/proc/bus/input/devices', 'utf8').split(/\n\s*\n/);
    for (const blk of blocks) {
      const nm = blk.match(/^N:\s*Name="([^"]+)"/m);
      if (!nm || !namePattern.test(nm[1])) continue;
      const hm = blk.match(/^H:\s*Handlers=.*\b(event\d+)\b/m);
      if (hm) return '/dev/input/' + hm[1];
    }
  } catch (e) {}
  return fallback;
}

function findPulseDevice(listCmd, preferredRegex, fallback, envObj) {
  try {
    const out = execSync(listCmd, { env: envObj, timeout: 2500 }).toString();
    const names = out.split(/\r?\n/).map(l => (l.split(/\s+/)[1] || '').trim()).filter(Boolean);
    const hit = names.find(n => preferredRegex.test(n));
    if (hit) return hit;
  } catch (e) {}
  return fallback;
}

function findPulseDefault(keyName, envObj) {
  try {
    const out = execSync('pactl info', { env: envObj, timeout: 2500 }).toString();
    const m = out.match(new RegExp('^' + keyName + ':\\s*(.+)$', 'm'));
    if (m && m[1].trim() && !m[1].includes('.monitor')) return m[1].trim();
  } catch (e) {}
  return '';
}

function loadOrInitStorageKey() {
  const keyFile = DATA + '/.storage_key';
  try {
    if (fs.existsSync(keyFile)) {
      const k = fs.readFileSync(keyFile, 'utf8').trim();
      if (k.length >= 16) return k;
    }
    // 若已有旧版配对数据，保留兼容密钥，绝不破坏已配对会话
    const legacyEntries = fs.readdirSync(DATA).filter(n => !n.startsWith('.') && n !== 'authentication');
    if (legacyEntries.length > 0) {
      return Buffer.alloc(32, 7).toString('base64');
    }
    const rnd = require('node:crypto').randomBytes(32).toString('base64');
    fs.writeFileSync(keyFile, rnd, { mode: 0o600 });
    return rnd;
  } catch (e) {
    return Buffer.alloc(32, 7).toString('base64');
  }
}

process.env.WINPLAY_DATA = DATA;
process.env.WINPLAY_RESOURCES = '/data/carplay/app/resources';
process.env.LINUXPLAY_STORAGE_KEY = process.env.LINUXPLAY_STORAGE_KEY || loadOrInitStorageKey();
process.env.WINPLAY_NATIVE = '/data/linuxplay/linux-platform.pl';

const AUTO_PAUSE_WLAN = (process.env.AUTO_PAUSE_WLAN_ON_CARPLAY || CONF.AUTO_PAUSE_WLAN_ON_CARPLAY || '1') === '1';
const PAUSE_STOCK_MAP = (process.env.PAUSE_STOCK_MAP_ON_CARPLAY || CONF.PAUSE_STOCK_MAP_ON_CARPLAY || '1') === '1';
const STEP_RANK = { idle: 0, bt_connecting: 1, bt_done_wait_wifi: 2, wifi_done_connecting: 3, connected: 4 };
let authStep = 'idle'; // 严格单调递增，仅在断连/退出时 resetAuthState()
let wlanPaused = false;
let mapPaused = false;
let handoffMisses = 0;

function findStockMapPids() {
  const pids = [];
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const c = fs.readFileSync('/proc/' + entry + '/cmdline', 'utf8').replace(/\0/g, ' ').trim();
        if (c.startsWith('page://com.yunos.map/map')) pids.push(parseInt(entry, 10));
      } catch (e) {}
    }
  } catch (e) {}
  return pids;
}

// 仅在 CarPlay 显示时动态冻结原厂地图（CPU=0%），收起/倒车/空调/断连/退出立刻解冻
function setStockMapPaused(pause, reason) {
  if (!PAUSE_STOCK_MAP) return;
  if (pause === mapPaused) return;
  const pids = findStockMapPids();
  if (!pids.length) { mapPaused = false; return; }
  const sig = pause ? 'SIGSTOP' : 'SIGCONT';
  let ok = false;
  for (const pid of pids) {
    try { process.kill(pid, sig); ok = true; } catch (e) {}
  }
  if (ok) {
    mapPaused = pause;
    console.log('[map] ' + (pause ? 'SIGSTOP freeze' : 'SIGCONT resume') + ' pid=' + pids.join(',') + ' (' + reason + ')');
  }
}

function advanceAuthStep(next) {
  if ((STEP_RANK[next] || 0) > (STEP_RANK[authStep] || 0)) authStep = next;
}

function resetAuthState(reason) {
  sessionConnected = false;
  autoPoppedThisSession = false;
  configured = false;
  handoffSentAt = 0;
  midHandoffHealed = false;
  authStep = 'idle';
  cancelVolRamp();
  setSessionFlag(false);
  setStockMapPaused(false, reason);
  setWlanScanPaused(false, reason, false);
  hideCarPlay(reason);
  for (const id of [...audioStreams.keys()]) stopAudioStream(id);
  for (const id of [...micStreams.keys()]) stopMicStream(id);
  releaseCarAudioSource();
}

function findWpaCtrl() {
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const c = fs.readFileSync('/proc/' + entry + '/cmdline', 'utf8').replace(/\0/g, ' ');
      if (!c.includes('wpa_supplicant')) continue;
      const m = c.match(/-g\s*(\S+)/);
      if (m && fs.existsSync(m[1])) return m[1];
    }
  } catch (e) {}
  return fs.existsSync('/keyinfo/misc/wifi/wpa_ctrl') ? '/keyinfo/misc/wifi/wpa_ctrl' : '';
}

function wpaCtrlCmd(ifname, cmd, sync) {
  const srv = findWpaCtrl();
  if (!srv) return;
  const pl = 'my ($ifn,$srv,$cmd)=@ARGV; my $cli="/tmp/wpac_h3_$$"; unlink $cli; ' +
    'socket(my $s,1,2,0) or exit 1; bind($s,pack("Sa108",1,$cli)) or exit 1; ' +
    'connect($s,pack("Sa108",1,$srv)) or exit 1; send($s,"IFNAME=$ifn $cmd",0); unlink $cli;';
  const full = 'perl -e ' + JSON.stringify(pl) + ' ' + JSON.stringify(ifname) + ' ' + JSON.stringify(srv) + ' ' + JSON.stringify(cmd);
  if (sync) {
    try { execSync(full, { timeout: 800 }); } catch (e) {}
  } else {
    exec(full, { timeout: 1500 }, () => {});
  }
}

// 安全暂停/恢复 wlan0 后台扫频（绝不 down wlan0 或碰 rfkill，避免连带打死 p2p-wlan0-0）
function setWlanScanPaused(pause, reason, sync) {
  if (!AUTO_PAUSE_WLAN || MODE !== 'hotspot' || !CP_NET_IF.startsWith('p2p-')) return;
  if (pause === wlanPaused) return;
  wlanPaused = pause;
  if (pause) {
    wpaCtrlCmd('wlan0', 'DISCONNECT', sync);
    wpaCtrlCmd('wlan0', 'SCAN_INTERVAL 3600', sync);
    console.log('[wlan] paused wlan0 scan (' + reason + ')');
  } else {
    wpaCtrlCmd('wlan0', 'SCAN_INTERVAL 5', sync);
    wpaCtrlCmd('wlan0', 'RECONNECT', sync);
    console.log('[wlan] resumed wlan0 scan (' + reason + ')');
  }
}

function setSessionFlag(up) {
  try { fs.writeFileSync('/tmp/cp-session-connected', up ? '1' : '0'); } catch (e) {}
}
setSessionFlag(false);

// ---------- 全局状态机 ----------
let child = null;
let sessionConnected = false;
let autoPoppedThisSession = false;
let visible = false;
let waitingKeyframe = false;
let inReverse = false;
let in360 = false;
let wasVisibleBeforeCamera = false;
let cameraExitTimer = null;
let muted = false;
let carMediaVol = 15; // 0..MAX_CAR_VOL (启动后从 D-Bus 读取真实值)
let carPhoneVol = 22; // 0..MAX_CAR_VOL

// ---------- GStreamer 视频硬解管线 ----------
const env = Object.assign({}, process.env, {
  XDG_RUNTIME_DIR: '/data/wayland',
  WAYLAND_DISPLAY: 'wayland-0',
});

const pipeline = USE_VIDEOCONVERT
  ? [
      '-q',
      'fdsrc', '!',
      'video/x-h264,stream-format=byte-stream', '!',
      'h264parse', '!',
      'ducatih264decvpe', '!',
      'videoconvert', '!',
      'waylandsink', 'sync=false',
    ]
  : [
      '-q',
      'fdsrc', '!',
      'video/x-h264,stream-format=byte-stream', '!',
      'h264parse', '!',
      'ducatih264decvpe', '!',
      'waylandsink', 'sync=false',
    ];

let gst = null;
let gstGen = 0, gstRestartAt = 0;
let spsPps = null;

function gstZombie() {
  if (!gst || !gst.pid) return true;
  try {
    const s = fs.readFileSync('/proc/' + gst.pid + '/stat', 'utf8');
    const i = s.lastIndexOf(')');
    return i < 0 || s.charAt(i + 2) === 'Z';
  } catch (e) { return true; }
}

function gstAlive() {
  return !!(gst && !gstZombie() && gst.stdin.writable &&
            gst.exitCode === null && gst.signalCode === null);
}

function ensureGst() {
  if (!visible || exiting) return;
  if (gstAlive()) return;
  const now = Date.now();
  if (now - gstRestartAt < 1200) return;
  gstRestartAt = now;
  console.log('[gst] watchdog respawn');
  try { if (gst && !gst.killed) gst.kill('SIGKILL'); } catch (e) {}
  gst = null;
  startGst();
}

function startGst() {
  if (!visible) return;
  const myGen = ++gstGen;
  gst = spawn('gst-launch-1.0', pipeline, { env, stdio: ['pipe', 'inherit', 'pipe'] });
  console.log('[gst] start pid=' + gst.pid + ' gen=' + myGen + ' res=' + CP_WIDTH + 'x' + CP_HEIGHT);
  gst.on('error', e => console.log('[gst] spawn error ' + e.message));
  gst.on('exit', (c, s) => {
    console.log('[gst] exit code=' + c + ' signal=' + s + ' gen=' + myGen);
    if (gstGen === myGen && !exiting) { gst = null; ensureGst(); }
  });
  gst.stdin.on('error', e => console.log('[gst] stdin ' + e.message));
  gst.stdin.on('drain', () => { paused = false; pump(); });
  gst.stderr.on('data', d => {
    const t = d.toString().trim();
    if (!t) return;
    console.log('[gst] ' + t.slice(0, 300));
    try { fs.appendFileSync('/tmp/gst.err', Date.now() + ' ' + t.slice(0, 500) + '\n'); } catch (e) {}
  });
  setTimeout(() => {
    try { if (spsPps && gst && gst.stdin.writable) gst.stdin.write(spsPps); } catch (e) {}
    paused = false; pump();
  }, 120);
}

let framesIn = 0, framesOut = 0, dropped = 0, lengthSize = 4, configured = false;
let vbytes = 0, lastStat = Date.now(), lastFrames = 0, lastBytes = 0, curFps = 0;
let vq = [], vqBytes = 0, paused = false;
const VQ_MAX_BYTES = 512 * 1024;
const VQ_MAX_FRAMES = 12;

function ackVideo(item) {
  if (!item || item.frameId === undefined) return;
  try {
    child && child.send({
      command: 'video-ack',
      frameId: item.frameId,
      generation: item.generation,
      decoderQueueSize: vq.length,
    });
  } catch (e) {}
}

function pump() {
  if (!gstAlive() || !visible || exiting) return;
  const targetGst = gst;
  while (vq.length) {
    const item = vq[0];
    const ok = targetGst.stdin.write(item.buf, err => {
      if (err) {
        ackVideo(item);
        if (!exiting && visible && gst === targetGst) {
          console.log('[gst] write err', err.message);
          ensureGst();
        }
        return;
      }
      framesOut++;
      ackVideo(item);
    });
    vq.shift();
    vqBytes -= item.buf.length;
    if (!ok) { paused = true; return; }
    paused = false;
  }
}

function dropQueuedVideo(needKeyframe) {
  while (vq.length) {
    const old = vq.shift();
    if (old) { vqBytes -= old.buf.length; dropped++; ackVideo(old); }
  }
  vqBytes = 0;
  if (needKeyframe && visible) {
    waitingKeyframe = true;
    requestKeyframeBurst();
  }
}

function writeBuf(buf, frameId, generation) {
  if (!visible) { dropped++; ackVideo({ frameId, generation }); return; }
  if (!gstAlive()) { dropped++; ackVideo({ frameId, generation }); ensureGst(); return; }
  if (vq.length >= VQ_MAX_FRAMES || vqBytes + buf.length > VQ_MAX_BYTES) {
    dropQueuedVideo(true);
    dropped++; ackVideo({ frameId, generation });
    return;
  }
  vq.push({ buf, frameId, generation });
  vqBytes += buf.length;
  pump();
}

function startCode(buf) { return Buffer.concat([Buffer.from([0, 0, 0, 1]), buf]); }

function toBuf(x) {
  if (Buffer.isBuffer(x)) return x;
  if (x && x.type === 'Buffer' && Array.isArray(x.data)) return Buffer.from(x.data);
  return Buffer.from(x || []);
}

function hideCarPlay(reason) {
  setStockMapPaused(false, 'hide-' + reason);
  if (!visible) return;
  visible = false; waitingKeyframe = false; touchInCarplay = false;
  console.log('[vis] hide CarPlay -> car UI (' + reason + ')');
  try { child && child.send({ command: 'touch', x: 0, y: 0, down: false }); } catch (e) {}
  try { gst && gst.kill('SIGKILL'); } catch (e) {}
  gst = null;
  vq.length = 0; vqBytes = 0; paused = false;
}

function requestKeyframeBurst() {
  for (const delay of [0, 180, 450, 900]) {
    setTimeout(() => {
      if (visible && waitingKeyframe) {
        try { child && child.send({ command: 'request-keyframe' }); } catch (e) {}
      }
    }, delay);
  }
}

function showCarPlay(reason) {
  if (inReverse || in360) {
    console.log('[vis] defer showCarPlay (' + reason + ') because camera active');
    wasVisibleBeforeCamera = true;
    return;
  }
  if (visible) return;
  cancelAcAutoReturn();
  visible = true; waitingKeyframe = true; lastSent = '';
  console.log('[vis] show CarPlay (' + reason + ')');
  claimCarAudioSource('show-' + reason, false);
  setStockMapPaused(true, 'show-' + reason);
  startGst();
  requestKeyframeBurst();
}

function onConfig(data) {
  const b = toBuf(data);
  if (b.length < 7 || b[0] !== 1) { console.log('[cfg] not avcC, len=' + b.length); return; }
  lengthSize = (b[4] & 0x03) + 1;
  const chunks = [];
  let p = 5;
  const nSps = b[p++] & 0x1f;
  for (let i = 0; i < nSps && p + 2 <= b.length; i++) {
    const len = b.readUInt16BE(p); p += 2;
    if (p + len > b.length) break;
    chunks.push(startCode(b.subarray(p, p + len))); p += len;
  }
  if (p < b.length) {
    const nPps = b[p++];
    for (let i = 0; i < nPps && p + 2 <= b.length; i++) {
      const len = b.readUInt16BE(p); p += 2;
      if (p + len > b.length) break;
      chunks.push(startCode(b.subarray(p, p + len))); p += len;
    }
  }
  spsPps = chunks.length ? Buffer.concat(chunks) : null;
  configured = true;
  sessionConnected = true;
  setSessionFlag(true);
  console.log('[cfg] avcC parsed, lenSize=' + lengthSize + ' bytes=' + b.length + ' spsPps=' + (spsPps ? spsPps.length : 0));

  if (!autoPoppedThisSession) {
    autoPoppedThisSession = true;
    if (inReverse || in360) {
      wasVisibleBeforeCamera = true;
      console.log('[vis] connected during reverse/360, will auto-show after camera exit');
    } else {
      visible = true;
      waitingKeyframe = false;
      setStockMapPaused(true, 'auto-show');
      startGst();
    }
  }
  if (spsPps && visible) writeBuf(spsPps);
}

function onFrame(data, frameId, generation) {
  const b = toBuf(data);
  framesIn++;
  vbytes += b.length;
  let p = 0;
  const parts = [];
  let hasIdr = false;
  while (p + lengthSize <= b.length) {
    let len;
    if (lengthSize === 4) len = b.readUInt32BE(p);
    else if (lengthSize === 2) len = b.readUInt16BE(p);
    else if (lengthSize === 1) len = b[p];
    else len = (b[p] << 8) | b[p + 1];
    p += lengthSize;
    if (len <= 0 || p + len > b.length) { parts.length = 0; break; }
    const nal = b.subarray(p, p + len);
    if ((nal[0] & 0x1f) === 5) hasIdr = true;
    parts.push(startCode(nal));
    p += len;
  }
  if (!visible) { dropped++; ackVideo({ frameId, generation }); return; }
  if (waitingKeyframe) {
    if (!hasIdr) { dropped++; ackVideo({ frameId, generation }); return; }
    waitingKeyframe = false;
    console.log('[vis] IDR received, resume video');
    if (spsPps) writeBuf(spsPps, undefined, generation);
  }
  writeBuf(parts.length === 0 ? b : Buffer.concat(parts), frameId, generation);
}

// ---------- 多路音频输出（AAC-LC 音乐 + WASM OPUS/LPCM 通话/Siri/导航）+ 原厂 SourceManager 音源接管 ----------
let OpusScript = null;
try {
  OpusScript = require('/data/linuxplay/node_modules/opusscript');
  console.log('[opus] WASM libopus loaded OK');
} catch (e) {
  console.log('[opus] WARN opusscript not found:', e.message);
}

const audioEnvBase = Object.assign({}, env, {
  PULSE_SERVER: process.env.PULSE_SERVER || 'unix:/run/pulse/native',
});
const AUDIO_SINK = process.env.AUDIO_SINK || CONF.AUDIO_SINK ||
  findPulseDevice('pactl list sinks short', /primary_sound/i, 'alsa_output.platform-primary_sound.analog-stereo', audioEnvBase);
const IS_PRIMARY_DSP = AUDIO_SINK.includes('primary_sound');
const AUDIO_SOURCE_NAME = process.env.AUDIO_SOURCE_NAME || CONF.AUDIO_SOURCE_NAME || 'KALAOK_ACC';
const MIC_SOURCE = process.env.MIC_SOURCE || CONF.MIC_SOURCE ||
  findPulseDevice('pactl list sources short', /multicapture/i, findPulseDefault('Default Source', audioEnvBase) || 'alsa_input.multicapture', audioEnvBase);

let audioSourceCid = '';
let lastSourceClaimAt = 0;

function dbusCallSrcMgr(method, ...strArgs) {
  const args = [
    '--system',
    '--dest=com.saic.ivi.AudioManager',
    '--type=method_call',
    '--print-reply',
    '/com/saic/ivi/AudioManager/SourceManager',
    'com.saic.ivi.AudioManager.SourceManager.' + method,
    ...strArgs.map(s => 'string:' + s),
  ];
  try {
    return execSync('dbus-send ' + args.map(a => '"' + String(a).replace(/"/g, '\\"') + '"').join(' '), { timeout: 2500 }).toString();
  } catch (e) {
    return '';
  }
}

function claimCarAudioSource(reason, force) {
  const now = Date.now();
  if (!force && now - lastSourceClaimAt < 400) return;
  lastSourceClaimAt = now;
  try {
    if (!audioSourceCid) {
      const r1 = dbusCallSrcMgr('SourceRegisterClient', AUDIO_SOURCE_NAME, 'MainAudio');
      const m = r1.match(/"connection_id"\s*:\s*"([^"]+)"/) || r1.match(/"connectionId"\s*:\s*"([^"]+)"/);
      if (m) {
        audioSourceCid = m[1];
        console.log('[src] registered ' + audioSourceCid);
      } else {
        console.log('[src] register failed:', r1.trim().slice(0, 160));
        return;
      }
      dbusCallSrcMgr('SourceSetState', audioSourceCid, 'AVAILABLE');
    }
    const r3 = dbusCallSrcMgr('SourceConnect', audioSourceCid);
    console.log('[src] connected ' + audioSourceCid + ' (' + (reason || 'auto') + ') -> ' + (r3.match(/\{[^}]+\}/) || ['ok'])[0]);
  } catch (e) {
    console.log('[src] claim err:', e.message);
  }
}

function releaseCarAudioSource() {
  if (!audioSourceCid) return;
  try {
    dbusCallSrcMgr('SourceDisconnect', audioSourceCid);
    dbusCallSrcMgr('SourceSetState', audioSourceCid, 'UNAVAILABLE');
    console.log('[src] released ' + audioSourceCid);
  } catch (e) {}
  audioSourceCid = '';
}

// 从原车 AudioManager 读取初始媒体/通话音量与静音态
function initCarVolumes() {
  try {
    const mOut = execSync(
      'dbus-send --system --dest=com.saic.ivi.AudioManager --type=method_call --print-reply /com/saic/ivi/AudioManager/Settings com.saic.ivi.AudioManager.Settings.GetVolume string:"Media"',
      { timeout: 2500 }
    ).toString();
    const mm = mOut.match(/"volume"\s*:\s*(\d+)/);
    if (mm) carMediaVol = parseInt(mm[1], 10);
  } catch (e) {}
  try {
    const pOut = execSync(
      'dbus-send --system --dest=com.saic.ivi.AudioManager --type=method_call --print-reply /com/saic/ivi/AudioManager/Settings com.saic.ivi.AudioManager.Settings.GetVolume string:"Phone"',
      { timeout: 2500 }
    ).toString();
    const pm = pOut.match(/"volume"\s*:\s*(\d+)/);
    if (pm) carPhoneVol = parseInt(pm[1], 10);
  } catch (e) {}
  try {
    const sOut = execSync(
      'dbus-send --system --dest=com.saic.ivi.AudioManager --type=method_call --print-reply /com/saic/ivi/AudioManager/Settings com.saic.ivi.AudioManager.Settings.GetMuteState',
      { timeout: 2500 }
    ).toString();
    const sm = sOut.match(/"state"\s*:\s*"([^"]+)"/);
    if (sm) muted = sm[1] !== 'off';
  } catch (e) {}
  console.log('[audio] sink=' + AUDIO_SINK + ' dsp=' + IS_PRIMARY_DSP + ' init vol: media=' + carMediaVol + '/' + MAX_CAR_VOL + ' phone=' + carPhoneVol + '/' + MAX_CAR_VOL + ' muted=' + muted);
}
initCarVolumes();

function volToPct(v) {
  if (v <= 0) return 0;
  return Math.min(100, Math.max(5, Math.round((v / Math.max(1, MAX_CAR_VOL)) * 100)));
}

function baseMediaPct() {
  // primary_sound 已由原车硬件 DSP 旋钮控制总音量：平时保持 100% 满动态，仅倒车/360 压低到 50%
  if (IS_PRIMARY_DSP) return (inReverse || in360) ? REVERSE_DUCK_PCT : 100;
  const base = volToPct(carMediaVol);
  return (inReverse || in360) ? Math.round((base * REVERSE_DUCK_PCT) / 100) : base;
}

let volRampTimer = null;
let volRampBusy = false;
let curMediaPct = IS_PRIMARY_DSP ? 100 : volToPct(carMediaVol);
let knownMediaIds = [];

function cancelVolRamp() {
  if (volRampTimer) { clearInterval(volRampTimer); volRampTimer = null; }
}

function targetMediaPct() {
  return volRampTimer ? curMediaPct : baseMediaPct();
}

function applyRampStepPct(pct, tag, done) {
  if (!knownMediaIds.length) {
    applyAllCarplayVolumes(tag);
    if (done) done();
    return;
  }
  if (volRampBusy) return;
  volRampBusy = true;
  const cmds = knownMediaIds.map(id => 'pactl set-sink-input-volume ' + id + ' ' + pct + '%');
  exec(cmds.join(' ; '), { env: audioEnvBase, timeout: 1000 }, () => {
    volRampBusy = false;
    console.log('[audio] ramp ' + knownMediaIds.join(',') + '@' + pct + '% (' + tag + ')');
    if (done) done();
  });
}

function startMediaVolRamp(toPct, tag) {
  cancelVolRamp();
  const fromPct = Number.isFinite(curMediaPct) ? curMediaPct : baseMediaPct();
  const steps = Math.max(1, Math.round(REVERSE_RAMP_MS / 100));
  if (fromPct === toPct || REVERSE_RAMP_MS <= 0 || steps <= 1) {
    curMediaPct = toPct;
    applyRampStepPct(toPct, tag);
    return;
  }
  let step = 1;
  const stepMs = Math.max(80, Math.round(REVERSE_RAMP_MS / steps));
  curMediaPct = Math.round(fromPct + (toPct - fromPct) / steps);
  applyRampStepPct(curMediaPct, tag);
  volRampTimer = setInterval(() => {
    if (volRampBusy) return;
    step++;
    if (step >= steps || exiting) {
      curMediaPct = toPct;
      cancelVolRamp();
      applyRampStepPct(toPct, tag, () => applyAllCarplayVolumes(tag));
      return;
    }
    curMediaPct = Math.round(fromPct + ((toPct - fromPct) * step) / steps);
    applyRampStepPct(curMediaPct, tag);
  }, stepMs);
}

function targetVoicePct() {
  if (IS_PRIMARY_DSP) return 100;
  return Math.max(30, volToPct(carPhoneVol));
}

const audioStreams = new Map(); // id -> { proc, opts, codec, isAac, isOpus, isMedia, opusDec, gotFirst, restarts }
let audioBytes = 0, audioPackets = 0;
let routeTimer = null, routeLog = '';

function adts(b, opts) {
  const sr = (opts && (opts.clockRate || opts.sampleRate)) || 48000;
  const ch = (opts && opts.channels) || 2;
  const srIdx = {96000:0,88200:1,64000:2,48000:3,44100:4,32000:5,24000:6,22050:7,16000:8,12000:9,11025:10,8000:11}[sr] ?? 3;
  const len = b.length + 7;
  const h = Buffer.alloc(7);
  h[0] = 0xFF; h[1] = 0xF1;
  h[2] = (1 << 6) | (srIdx << 2) | ((ch >> 2) & 1);
  h[3] = ((ch & 3) << 6) | ((len >> 11) & 0x03);
  h[4] = (len >> 3) & 0xFF;
  h[5] = ((len & 0x07) << 5) | 0x1F;
  h[6] = 0xFC;
  return Buffer.concat([h, b]);
}

let volSyncBusy = false;
let sinkMuteCleared = false;
const appliedStreamState = new Map(); // id -> "sink:mute:pct"

function applyAllCarplayVolumes(reason) {
  if (volSyncBusy || exiting) return;
  volSyncBusy = true;
  const mPct = targetMediaPct();
  const vPct = targetVoicePct();
  const force = !!reason;
  exec('pactl list sink-inputs', { env: audioEnvBase, timeout: 2500 }, (err, stdout) => {
    volSyncBusy = false;
    if (err) {
      if (force) console.log('[audio] sync err:', err.message);
      return;
    }
    const found = [];
    const seen = new Set();
    let curId = null, curApp = '', curSink = '';
    const flush = () => {
      if (!curId) return;
      if (curApp === 'carplay-media' || curApp === 'carplay' || curApp === 'gst-launch-1.0') {
        found.push({ id: curId, kind: 'media', pct: mPct, sink: curSink });
      } else if (curApp === 'carplay-voice') {
        found.push({ id: curId, kind: 'voice', pct: vPct, sink: curSink });
      }
    };
    for (const line of String(stdout || '').split('\n')) {
      const m1 = line.match(/^Sink Input #(\d+)/);
      if (m1) { flush(); curId = m1[1]; curApp = ''; curSink = ''; continue; }
      const ms = line.match(/^\s*Sink:\s*(\S+)/);
      if (ms) { curSink = ms[1]; continue; }
      const m2 = line.match(/application\.name\s*=\s*"([^"]+)"/);
      if (m2) curApp = m2[1];
    }
    flush();
    knownMediaIds = found.filter(x => x.kind === 'media').map(x => x.id);

    const muteFlag = muted ? '1' : '0';
    const cmds = [];
    for (const item of found) {
      seen.add(item.id);
      const sig = AUDIO_SINK + ':' + muteFlag + ':' + item.pct;
      if (!force && appliedStreamState.get(item.id) === sig) continue;
      appliedStreamState.set(item.id, sig);
      if (force || item.sink !== AUDIO_SINK) cmds.push('pactl move-sink-input ' + item.id + ' ' + AUDIO_SINK);
      cmds.push('pactl set-sink-input-mute ' + item.id + ' ' + muteFlag);
      cmds.push('pactl set-sink-input-volume ' + item.id + ' ' + item.pct + '%');
    }
    for (const id of [...appliedStreamState.keys()]) {
      if (!seen.has(id)) appliedStreamState.delete(id);
    }
    if ((force || !sinkMuteCleared) && found.length) {
      sinkMuteCleared = true;
      cmds.push('pactl set-sink-mute ' + AUDIO_SINK + ' 0');
    }
    if (cmds.length) {
      exec(cmds.join(' ; '), { env: audioEnvBase, timeout: 3000 }, e2 => {
        if (e2) console.log('[audio] apply err:', e2.message);
      });
    }
    const tag = found.map(x => x.id + ':' + x.kind + '@' + x.pct + '%').join(',') + (muted ? ':MUTE' : '');
    if (force || tag !== routeLog) {
      routeLog = tag;
      console.log('[audio] sync ' + (tag || 'none') + (reason ? ' (' + reason + ')' : ''));
    }
  });
}

function startAudioStream(id, opts) {
  stopAudioStream(id);
  claimCarAudioSource('audio-open-' + id, false);

  const codec = (opts && opts.codec) || 'aac';
  const isMedia = !!(opts && opts.media);
  const isOpus = codec === 'opus';
  const isAac = !isOpus && (codec === 'aac' || (isMedia && codec !== 'pcm'));
  const rate = (opts && (opts.clockRate || opts.sampleRate)) || (isAac || isOpus ? 48000 : 16000);
  const ch = (opts && opts.channels) || (isAac ? 2 : 1);

  let opusDec = null;
  if (isOpus) {
    if (!OpusScript) {
      console.log('[audio] ERROR opus stream id=' + id + ' but opusscript not loaded');
      return;
    }
    try {
      const decRate = [8000, 12000, 16000, 24000, 48000].includes(rate) ? rate : 48000;
      opusDec = new OpusScript(decRate, ch, OpusScript.Application.VOIP);
    } catch (e) {
      console.log('[audio] opus decoder init fail:', e.message);
      return;
    }
  } else if (!isAac && codec !== 'pcm') {
    console.log('[audio] unsupported codec=' + codec + ' id=' + id);
    return;
  }

  const pcmRate = isOpus ? ([8000, 12000, 16000, 24000, 48000].includes(rate) ? rate : 48000) : rate;
  const pipe = isAac
    ? [
        '-q', 'fdsrc', '!',
        'audio/mpeg,mpegversion=4,stream-format=adts,parsed=false', '!',
        'aacparse', '!', 'faad', '!',
        'audioconvert', '!', 'audioresample', '!',
        'pulsesink', 'device=' + AUDIO_SINK, 'sync=false',
      ]
    : [
        '-q', 'fdsrc', '!',
        'audioparse', 'format=raw', 'raw-format=s16le', 'rate=' + pcmRate, 'channels=' + ch, '!',
        'queue', 'max-size-time=120000000', 'max-size-bytes=0', 'max-size-buffers=0', '!',
        'audioconvert', '!', 'audioresample', '!',
        'pulsesink', 'device=' + AUDIO_SINK, 'buffer-time=120000', 'latency-time=20000', 'sync=false',
      ];

  const appName = isMedia ? 'carplay-media' : 'carplay-voice';
  const role = isMedia ? 'music' : 'phone';
  const cidProp = audioSourceCid ? (' connection_id=' + audioSourceCid) : '';
  const aEnv = Object.assign({}, audioEnvBase, {
    PULSE_PROP: 'application.name=' + appName + ' media.role=' + role + cidProp,
  });

  const proc = spawn('gst-launch-1.0', pipe, { env: aEnv, stdio: ['pipe', 'inherit', 'pipe'] });
  const entry = { proc, opts, codec, isAac, isOpus, isMedia, opusDec, gotFirst: false, restarts: 0 };
  audioStreams.set(id, entry);

  proc.stderr.on('data', d => {
    const t = d.toString().trim();
    if (!t) return;
    console.log('[agst:' + id + '] ' + t.slice(0, 260));
    try { fs.appendFileSync('/tmp/agst.err', Date.now() + ' [' + id + '] ' + t.slice(0, 400) + '\n'); } catch (e) {}
  });
  proc.on('exit', (c, s) => {
    console.log('[agst:' + id + '] exit', c, s);
    if (audioStreams.get(id) === entry) {
      entry.proc = null;
      if (entry.restarts < 5) {
        entry.restarts++;
        setTimeout(() => { if (audioStreams.get(id) === entry) startAudioStream(id, opts); }, 500);
      }
    }
  });
  proc.stdin.on('error', e => console.log('[agst:' + id + '] stdin', e.message));

  console.log('[audio] open id=' + id + ' kind=' + appName + ' codec=' + codec + ' rate=' + pcmRate + ' ch=' + ch + ' sink=' + AUDIO_SINK);
  setTimeout(() => applyAllCarplayVolumes('open-' + id), 400);
  setTimeout(() => applyAllCarplayVolumes(), 1600);
  if (!routeTimer) routeTimer = setInterval(() => {
    if (audioStreams.size === 0) { clearInterval(routeTimer); routeTimer = null; return; }
    applyAllCarplayVolumes();
  }, 5000);
}

function stopAudioStream(id) {
  const entry = audioStreams.get(id);
  if (!entry) return;
  audioStreams.delete(id);
  try { entry.proc && entry.proc.kill('SIGKILL'); } catch (e) {}
  try { entry.opusDec && entry.opusDec.delete(); } catch (e) {}
  console.log('[audio] closed id=' + id);
}

function onAudioData(id, data) {
  const entry = audioStreams.get(id);
  if (!entry || !entry.proc || !entry.proc.stdin.writable) return;
  const b = toBuf(data);
  audioBytes += b.length;
  audioPackets++;
  try {
    let payload = b;
    if (entry.isAac) {
      payload = adts(b, entry.opts);
    } else if (entry.isOpus && entry.opusDec) {
      payload = entry.opusDec.decode(b);
    }
    if (!entry.gotFirst) {
      entry.gotFirst = true;
      console.log('[audio] first pkt id=' + id + ' codec=' + entry.codec + ' in=' + b.length + 'B out=' + payload.length + 'B');
    }
    if (payload && payload.length) entry.proc.stdin.write(payload);
  } catch (e) {
    if (!entry.gotFirst) {
      entry.gotFirst = true;
      console.log('[audio] decode err id=' + id + ' codec=' + entry.codec + ':', e.message);
    }
  }
}

// ---------- 全双工车机麦克风上行（WASM OPUS 编码 / LPCM 直通：Siri / 微信语音 / 电话通话） ----------
const micStreams = new Map(); // id -> { proc, buf, opusEnc, pkts }

function startMicStream(id, opts) {
  stopMicStream(id);
  const codec = (opts && opts.codec) || 'opus';
  const reqRate = (opts && opts.sampleRate) || 16000;
  const rate = [8000, 12000, 16000, 24000, 48000].includes(reqRate) ? reqRate : 16000;
  const ch = (opts && opts.channels) || 1;
  const frameMs = (opts && opts.frameMs) || 20;
  const samplesPerPkt = Math.max(160, Math.round((rate * frameMs) / 1000));
  const bytesPerPkt = samplesPerPkt * ch * 2;

  let opusEnc = null;
  if (codec === 'opus') {
    if (!OpusScript) {
      console.log('[mic] ERROR opus mic requested but opusscript not loaded');
      return;
    }
    try {
      opusEnc = new OpusScript(rate, ch, OpusScript.Application.VOIP);
      if (opts && opts.bitrate && opts.bitrate >= 6000 && opts.bitrate <= 128000) {
        try { opusEnc.setBitrate(opts.bitrate); } catch (e) {}
      }
      const micCx = parseInt(process.env.MIC_COMPLEXITY || CONF.MIC_COMPLEXITY || '4', 10);
      if (Number.isInteger(micCx) && micCx >= 0 && micCx <= 10) {
        try { opusEnc.encoderCTL(4010, micCx); } catch (e) {}
      }
    } catch (e) {
      console.log('[mic] opus encoder init fail:', e.message);
      return;
    }
  }

  // 动态探测原厂车内麦克风 ALSA 采集卡（eRX5 为 HEROHOSTIOSD0，直连 arecord 绕开 PulseAudio multicapture 静音 Bug）
  let alsaMicDev = '';
  try {
    const cardsTxt = fs.readFileSync('/proc/asound/cards', 'utf8');
    const cm = cardsTxt.match(/^\s*(\d+)\s+\[[^\]]*HEROHOSTIOSD0[^\]]*\]/m);
    if (cm) alsaMicDev = 'plughw:' + cm[1] + ',0';
  } catch (e) {}
  const useAlsaDirect = !!alsaMicDev && ch === 1 && !process.env.MIC_SOURCE;
  const micGain = parseFloat(process.env.MIC_GAIN || CONF.MIC_GAIN || '1.0') || 1.0;

  let proc;
  if (useAlsaDirect) {
    proc = spawn('arecord', [
      '-D', alsaMicDev, '-f', 'S16_LE', '-r', String(rate), '-c', '1', '-q', '-t', 'raw',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    const micPipe = [
      '-q',
      'pulsesrc', 'device=' + MIC_SOURCE, '!',
      'audioconvert', '!', 'audioresample', '!',
      'audio/x-raw,format=S16LE,channels=' + ch + ',rate=' + rate, '!',
      'fdsink', 'fd=1',
    ];
    const mEnv = Object.assign({}, audioEnvBase, {
      PULSE_PROP: 'application.name=carplay-mic media.role=phone',
    });
    proc = spawn('gst-launch-1.0', micPipe, { env: mEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  const srcLabel = useAlsaDirect ? alsaMicDev : MIC_SOURCE;
  const gainBuf = micGain !== 1.0 ? Buffer.allocUnsafe(bytesPerPkt) : null;
  const state = { proc, buf: Buffer.alloc(0), opusEnc, pkts: 0 };
  micStreams.set(id, state);

  proc.stdout.on('data', chunk => {
    if (micStreams.get(id) !== state) return;
    state.buf = state.buf.length ? Buffer.concat([state.buf, chunk]) : chunk;
    while (state.buf.length >= bytesPerPkt) {
      const pcmPkt = state.buf.subarray(0, bytesPerPkt);
      state.buf = state.buf.length === bytesPerPkt ? Buffer.alloc(0) : state.buf.subarray(bytesPerPkt);
      let pktPeak = 0;
      const outPcm = gainBuf || pcmPkt;
      const needLog = state.pkts === 0 || (state.pkts + 1) % 50 === 0;
      if (gainBuf) {
        for (let i = 0; i < samplesPerPkt * ch; i++) {
          let v = Math.round(pcmPkt.readInt16LE(i * 2) * micGain);
          if (v > 32767) v = 32767;
          else if (v < -32768) v = -32768;
          gainBuf.writeInt16LE(v, i * 2);
          if (needLog) { const a = Math.abs(v); if (a > pktPeak) pktPeak = a; }
        }
      } else if (needLog) {
        for (let i = 0; i < samplesPerPkt * ch; i++) {
          const a = Math.abs(pcmPkt.readInt16LE(i * 2));
          if (a > pktPeak) pktPeak = a;
        }
      }

      let outPkt = outPcm;
      if (state.opusEnc) {
        try { outPkt = state.opusEnc.encode(outPcm, samplesPerPkt); }
        catch (e) { continue; }
      }
      state.pkts++;
      if (state.pkts === 1) {
        console.log('[mic] first pkt sent id=' + id + ' src=' + srcLabel + ' codec=' + codec + ' pcm=' + outPcm.length + 'B out=' + outPkt.length + 'B samples=' + samplesPerPkt + ' peak=' + pktPeak);
      } else if (state.pkts % 50 === 0) {
        console.log('[mic] alive id=' + id + ' src=' + srcLabel + ' pkts=' + state.pkts + ' peak=' + pktPeak + ' out=' + outPkt.length + 'B');
      }
      try { child && child.send({ command: 'mic', id, data: outPkt, samples: samplesPerPkt }); } catch (e) {}
    }
  });
  proc.stderr.on('data', d => {
    const t = d.toString().trim();
    if (t) console.log('[mic:' + id + '] ' + t.slice(0, 200));
  });
  proc.on('exit', (c, s) => {
    console.log('[mic:' + id + '] exit code=' + c + ' sig=' + s + ' pkts=' + state.pkts);
    if (micStreams.get(id) === state) {
      micStreams.delete(id);
      try { state.opusEnc && state.opusEnc.delete(); } catch (e) {}
    }
  });

  console.log('[mic] OPEN id=' + id + ' codec=' + codec + ' src=' + srcLabel + ' gain=' + micGain + ' rate=' + rate + ' ch=' + ch + ' frameMs=' + frameMs + ' bytes/pkt=' + bytesPerPkt);
}

function stopMicStream(id) {
  const state = micStreams.get(id);
  if (!state) return;
  micStreams.delete(id);
  try { state.proc && state.proc.kill('SIGKILL'); } catch (e) {}
  try { state.opusEnc && state.opusEnc.delete(); } catch (e) {}
  console.log('[mic] CLOSED id=' + id + ' pkts=' + state.pkts);
}

// ---------- D-Bus 只读监听：倒挡 + 360 + 原车音量旋钮 + 原车静音 ----------
function enterCameraMode(src) {
  if (cameraExitTimer) { clearTimeout(cameraExitTimer); cameraExitTimer = null; }
  const already = inReverse || in360;
  if (src === 'gearR') inReverse = true;
  if (src === 'srv360') in360 = true;
  if (!already) {
    wasVisibleBeforeCamera = visible || acAutoReturn;
    cancelAcAutoReturn();
    console.log('[cam] ENTER (' + src + '), wasVisible=' + wasVisibleBeforeCamera);
    if (visible) hideCarPlay('cam-' + src);
    startMediaVolRamp(baseMediaPct(), 'cam-enter');
  }
}

function maybeExitCameraMode(src) {
  if (src === 'gearOut') inReverse = false;
  if (src === 'srv360Out') in360 = false;
  if (inReverse || in360) return;
  if (cameraExitTimer) clearTimeout(cameraExitTimer);
  cameraExitTimer = setTimeout(() => {
    cameraExitTimer = null;
    if (inReverse || in360) return;
    console.log('[cam] EXIT -> smooth restore vol & screen (wasVisible=' + wasVisibleBeforeCamera + ')');
    startMediaVolRamp(baseMediaPct(), 'cam-exit');
    if (wasVisibleBeforeCamera && sessionConnected) {
      wasVisibleBeforeCamera = false;
      showCarPlay('cam-exit');
    }
  }, 250);
}

let dbusMon = null;
function startDbusMonitor() {
  try {
    dbusMon = spawn('dbus-monitor', [
      '--system',
      "type='signal',interface='com.saic.ivi.CarService',member='GearStatus'",
      "type='signal',interface='com.saic.ivi.ADAS.Srv.Service',member='Notification'",
      "type='signal',interface='com.saic.ivi.AudioManager.Settings',member='VolumeChanged'",
      "type='signal',interface='com.saic.ivi.AudioManager.Settings',member='MuteStateChanged'",
      "type='signal',interface='com.saic.ivi.AudioManager.SourceManager',member='SourceConnectionStateChanged'",
    ], { stdio: ['ignore', 'pipe', 'ignore'] });

    let curMember = '';
    let volGroup = '';
    let srcArgs = [];
    let buf = '';
    dbusMon.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const raw of lines) {
        const line = raw.trim();
        if (line.startsWith('signal ')) {
          volGroup = '';
          srcArgs = [];
          if (line.includes('member=GearStatus')) curMember = 'GearStatus';
          else if (line.includes('member=Notification') && line.includes('ADAS')) curMember = 'ADAS';
          else if (line.includes('member=VolumeChanged')) curMember = 'VolumeChanged';
          else if (line.includes('member=MuteStateChanged')) curMember = 'MuteStateChanged';
          else if (line.includes('member=SourceConnectionStateChanged')) curMember = 'SourceChanged';
          else curMember = '';
          continue;
        }
        if (!curMember) continue;

        if (curMember === 'SourceChanged' && line.startsWith('string ')) {
          const sm = line.match(/^string\s+"([^"]*)"/);
          if (sm) {
            srcArgs.push(sm[1]);
            if (srcArgs.length === 4) {
              const [srcName, cid, trigger, st] = srcArgs;
              console.log('[dbus] SourceChanged ' + srcName + ' cid=' + cid + ' trig=' + trigger + ' state=' + st);
              // CarPlay 处于前台且正在连接时，阻止切歌键误拉起原车 MEDIA_ONLINE / AUDIO_BOOK 抢占音源
              if (sessionConnected && visible && srcName !== AUDIO_SOURCE_NAME && st === 'CONNECTED') {
                setTimeout(() => {
                  if (sessionConnected && visible) claimCarAudioSource('anti-hijack-' + srcName, true);
                }, 150);
              }
              curMember = '';
            }
          }
          continue;
        }

        if (curMember === 'GearStatus' && line.startsWith('string ')) {
          const m = line.match(/"sigVal"\s*:\s*"([^"]+)"/);
          if (m) {
            const val = m[1];
            console.log('[dbus] GearStatus=' + val);
            if (val === '2') enterCameraMode('gearR');
            else if (inReverse) maybeExitCameraMode('gearOut');
          }
        } else if (curMember === 'ADAS' && line.startsWith('string ')) {
          const nm = line.match(/"sigName"\s*:\s*"([^"]+)"/);
          const vm = line.match(/"sigValue"\s*:\s*"([^"]+)"/);
          if (nm && vm) {
            console.log('[dbus] ADAS ' + nm[1] + '=' + vm[1]);
            const k = nm[1], v = vm[1];
            if (k === 'Start' && v === '1') enterCameraMode('srv360');
            else if ((k === 'Start' && v === '0') || (k === 'Stop' && v === '1') ||
                     (k === 'Status' && (v === 'off' || v === 'exit' || v === 'idle' || v === 'close'))) {
              maybeExitCameraMode('srv360Out');
            }
          }
        } else if (curMember === 'VolumeChanged') {
          if (!volGroup && line.startsWith('string ')) {
            const gm = line.match(/^string\s+"([^"]+)"/);
            if (gm) volGroup = gm[1];
          } else {
            const im = line.match(/^(?:int32|uint32|int16|byte)\s+(\d+)/) || line.match(/^string\s+"(\d+)"/);
            if (im) {
              const nv = parseInt(im[1], 10);
              console.log('[dbus] VolumeChanged group=' + (volGroup || '?') + ' vol=' + nv);
              if (!volGroup || /media|navi|tts|voice/i.test(volGroup)) carMediaVol = nv;
              if (/phone|ring/i.test(volGroup)) carPhoneVol = nv;
              else carMediaVol = nv;
              applyAllCarplayVolumes('knob-' + nv);
              curMember = '';
            }
          }
        } else if (curMember === 'MuteStateChanged' && line.startsWith('string ')) {
          const sm = line.match(/^string\s+"([^"]+)"/);
          if (sm) {
            muted = sm[1] !== 'off';
            console.log('[dbus] MuteStateChanged=' + sm[1] + ' -> muted=' + muted);
            applyAllCarplayVolumes('dbus-mute');
            curMember = '';
          }
        }
      }
    });
    dbusMon.on('exit', () => { dbusMon = null; if (!exiting) setTimeout(startDbusMonitor, 5000); });
    console.log('[dbus] GearStatus + ADAS + VolumeChanged + MuteStateChanged monitor started');
  } catch (e) {
    console.log('[dbus] monitor error:', e.message);
  }
}
startDbusMonitor();

// ---------- 物理按键：自动发现 ipcl-keypad（只读不 grab，失败回退 /dev/input/event0） ----------
const KEY_DEV = process.env.KEY_DEV || CONF.KEY_DEV || findInputDevice(/ipcl-keypad|keypad/i, '/dev/input/event0');
const KEY_HOME_REAL = 139;
const KEY_HOME_ALT = 102;
const KEY_MUTE = 113;
const KEY_NEXT = 163, KEY_PREV = 165, KEY_PLAYPAUSE = 164, KEY_PLAY = 207, KEY_PAUSE = 119;
const KEY_CHANNELUP = 403, KEY_CHANNELDOWN = 402;
const KEY_CALL_ANSWER = parseInt(process.env.KEY_CALL_ANSWER || CONF.KEY_CALL_ANSWER || '169', 10);
const KEY_CALL_END = parseInt(process.env.KEY_CALL_END || CONF.KEY_CALL_END || '0', 10);
const TEL_ANSWER_IDX = parseInt(process.env.TELEPHONY_ANSWER_INDEX || CONF.TELEPHONY_ANSWER_INDEX || '1', 10);
const TEL_END_IDX = parseInt(process.env.TELEPHONY_END_INDEX || CONF.TELEPHONY_END_INDEX || '3', 10);
const CALL_LONG_MS = parseInt(process.env.CALL_LONG_MS || CONF.CALL_LONG_MS || '700', 10);
let callLongTimer = null;
let callLongFired = false;

function sendTelephony(idx, tag) {
  if (!sessionConnected) return;
  try {
    child && child.send({ command: 'telephony', index: idx });
    console.log('[key] telephony ' + tag + '=' + idx);
  } catch (e) {}
}

function onKey(code, value) {
  // 方向盘电话键 (169)：支持短按接听 / 长按挂断（需监听按下与松开，忽略 repeat=2）
  if (KEY_CALL_ANSWER > 0 && code === KEY_CALL_ANSWER) {
    if (value === 1) {
      console.log('[key] down code=' + code + ' visible=' + visible);
      if (KEY_CALL_END > 0) {
        sendTelephony(TEL_ANSWER_IDX, 'answer');
      } else {
        callLongFired = false;
        if (callLongTimer) clearTimeout(callLongTimer);
        callLongTimer = setTimeout(() => {
          callLongTimer = null;
          callLongFired = true;
          sendTelephony(TEL_END_IDX, 'hangup-long');
        }, CALL_LONG_MS);
      }
    } else if (value === 0 && KEY_CALL_END <= 0) {
      if (callLongTimer) { clearTimeout(callLongTimer); callLongTimer = null; }
      if (!callLongFired) sendTelephony(TEL_ANSWER_IDX, 'answer-short');
      callLongFired = false;
    }
    return;
  }
  if (value !== 1) return;
  console.log('[key] down code=' + code + ' visible=' + visible);
  if (code === KEY_HOME_REAL || code === KEY_HOME_ALT) {
    cancelAcAutoReturn();
    if (visible) hideCarPlay('home-key-' + code);
    return;
  }
  if (code === KEY_MUTE) {
    // 静音同步由 D-Bus MuteStateChanged 主控；这里仅做 250ms 兜底检查
    return;
  }
  if (KEY_CALL_END > 0 && code === KEY_CALL_END) {
    sendTelephony(TEL_END_IDX, 'end');
    return;
  }
  let media = 0;
  if (code === KEY_CHANNELUP || code === KEY_NEXT) media = 4;
  else if (code === KEY_CHANNELDOWN || code === KEY_PREV) media = 5;
  else if (code === KEY_PLAYPAUSE) media = 3;
  else if (code === KEY_PLAY) media = 1;
  else if (code === KEY_PAUSE) media = 2;
  if (media && sessionConnected) {
    try { child && child.send({ command: 'media', index: media }); console.log('[key] media=' + media); } catch (e) {}
    // 防原车音乐/网络电台在按切歌键后抢占音源
    if (visible && (code === KEY_CHANNELDOWN || code === KEY_CHANNELUP)) {
      setTimeout(() => { if (sessionConnected && visible) claimCarAudioSource('key-guard-' + code, true); }, 200);
    }
  }
}

let keyFd = -1;
try { keyFd = fs.openSync(KEY_DEV, 'r'); console.log('[key] opened', KEY_DEV); }
catch (e) { console.log('[key] open failed', e.message); }
const kEv = Buffer.alloc(16);
function readKeyEvent() {
  if (keyFd < 0) return;
  fs.read(keyFd, kEv, 0, 16, null, (err, n) => {
    if (!err && n === 16) {
      const type = kEv.readUInt16LE(8), code = kEv.readUInt16LE(10), value = kEv.readInt32LE(12);
      if (type === 1) { try { onKey(code, value); } catch (e) { console.log('[key] err', e.message); } }
    }
    setImmediate(readKeyEvent);
  });
}
readKeyEvent();

// ---------- 触摸回传：自动发现电容触摸屏（Y 轴分区保护底部空调条，失败回退 /dev/input/event5） ----------
const TOUCH_DEV = process.env.TOUCH_DEV || CONF.TOUCH_DEV || findInputDevice(/cyttsp|touch|fts|gt9|ilitek/i, '/dev/input/event5');
const ABS_MAX_X = parseInt(process.env.TOUCH_MAX_X || CONF.TOUCH_MAX_X || String(Math.max(1, CP_WIDTH - 1)), 10);
let curX = 0, curY = 0, curSlot = 0, touching = false, prevTouching = false;
let touchInCarplay = false, lastSent = '';

function sendTouch() {
  if (!visible) {
    // 正在操作原车空调面板时，每次触摸重置自动跳回 CarPlay 的倒计时
    if (touching && !prevTouching && acAutoReturn && !inReverse && !in360) {
      scheduleAcAutoReturn('ac-touch');
    }
    lastSent = ''; touchInCarplay = false; prevTouching = touching;
    return;
  }
  const cpBottom = CP_TOP + CP_HEIGHT;
  if (touching && !prevTouching) {
    if (curY >= cpBottom) {
      touchInCarplay = false;
      const isAcZone = (curX < 400 || curX > 700);
      console.log('[touch] dock tap x=' + curX + ' y=' + curY + ' acZone=' + isAcZone);
      if (AC_TAP_HIDE) {
        hideCarPlay(isAcZone ? 'ac-bar-tap' : 'dock-tap');
        if (isAcZone) scheduleAcAutoReturn('ac-bar-tap');
      }
    } else if (curY < CP_TOP) {
      touchInCarplay = false;
    } else {
      touchInCarplay = true;
    }
  }
  prevTouching = touching;
  if (!touchInCarplay) {
    if (!touching) lastSent = '';
    return;
  }
  const x = Math.min(1, Math.max(0, curX / ABS_MAX_X));
  const y = Math.min(1, Math.max(0, (curY - CP_TOP) / Math.max(1, CP_HEIGHT - 1)));
  const key = x.toFixed(4) + ',' + y.toFixed(4) + ',' + (touching ? 1 : 0);
  if (key === lastSent) return;
  lastSent = key;
  try { child && child.send({ command: 'touch', x, y, down: touching }); } catch (e) {}
  if (!touching) touchInCarplay = false;
}

let touchFd = -1;
try { touchFd = fs.openSync(TOUCH_DEV, 'r'); console.log('[touch] opened', TOUCH_DEV); }
catch (e) { console.log('[touch] open failed', e.message); }
const evBuf = Buffer.alloc(16);
function readEvent() {
  if (touchFd < 0) return;
  fs.read(touchFd, evBuf, 0, 16, null, (err, n) => {
    if (!err && n === 16) {
      const type = evBuf.readUInt16LE(8);
      const code = evBuf.readUInt16LE(10);
      const value = evBuf.readInt32LE(12);
      if (type === 3) {
        if (code === 47) curSlot = value;
        else if (curSlot === 0) {
          if (code === 53) curX = value;
          else if (code === 54) curY = value;
          else if (code === 57) touching = value >= 0;
        }
      } else if (type === 1 && code === 330) {
        touching = value !== 0;
      } else if (type === 0) {
        sendTouch();
      }
    }
    setImmediate(readEvent);
  });
}
readEvent();

// ---------- 本地控制 API (127.0.0.1:17081) ----------
const ctrlSrv = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (url === '/show') {
    if (sessionConnected) showCarPlay('desktop-icon');
    res.end(JSON.stringify({ ok: true, connected: sessionConnected, visible }));
    return;
  }
  if (url === '/hide') {
    hideCarPlay('api-hide');
    res.end(JSON.stringify({ ok: true, visible }));
    return;
  }
  res.end(JSON.stringify({
    ok: true,
    connected: sessionConnected,
    visible,
    inReverse,
    in360,
    muted,
    carMediaVol,
    carPhoneVol,
    audioStreams: audioStreams.size,
    micStreams: micStreams.size,
    fps: curFps,
    framesIn,
    dropped,
    audioPackets,
    netIf: CP_NET_IF,
    ssid: CP_SSID,
    channel: CP_CHANNEL,
    width: CP_WIDTH,
    height: CP_HEIGHT,
    top: CP_TOP,
    authStep,
    wlanPaused,
    mapPaused,
    handoffMisses,
    targetMac: MAC,
  }));
});
ctrlSrv.listen(CTRL_PORT, '127.0.0.1', () => {
  console.log('[ctrl] listening on 127.0.0.1:' + CTRL_PORT);
});
ctrlSrv.on('error', e => console.log('[ctrl] err:', e.message));

setInterval(() => { if (visible && !gstAlive()) ensureGst(); }, 2000);

// ---------- 启动 CarPlay 引擎 ----------
console.log('[host] v3 target=' + MAC + ' if=' + CP_NET_IF + ' ssid=' + CP_SSID + ' ch=' + CP_CHANNEL + ' res=' + CP_WIDTH + 'x' + CP_HEIGHT + ' top=' + CP_TOP);

child = fork('/data/carplay/app/build/engine/run.js', [], {
  execPath: '/data/carplay/node.sh',
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  serialization: 'advanced',
});

// ---------- MFi 认证后防卡死看门狗（若停在“等待CarPlay请求”超过 25s 自动重启重试） ----------
let mfiWatchdog = null;
function armMfiWatchdog() {
  if (mfiWatchdog) clearTimeout(mfiWatchdog);
  mfiWatchdog = setTimeout(() => {
    mfiWatchdog = null;
    if (!sessionConnected) {
      console.log('[watchdog] stuck after MFi auth for 25s without CarPlay negotiation, restarting...');
      hardExit();
    }
  }, 25000);
}
function clearMfiWatchdog() {
  if (mfiWatchdog) { clearTimeout(mfiWatchdog); mfiWatchdog = null; }
}

child.on('message', m => {
  if (!m || typeof m !== 'object') return;
  if (m.type === 'video-config') {
    clearMfiWatchdog();
    handoffSentAt = 0; midHandoffHealed = false; handoffMisses = 0;
    advanceAuthStep('connected');
    setWlanScanPaused(true, 'video-config', false);
    onConfig(m.data);
    return;
  }
  if (m.type === 'video-frame') { onFrame(m.data, m.frameId, m.generation); return; }
  if (m.type === 'audio-config') {
    console.log('[MSG]', JSON.stringify(m).slice(0, 260));
    startAudioStream(m.id, m.opts || {});
    return;
  }
  if (m.type === 'audio') { onAudioData(m.id, m.data); return; }
  if (m.type === 'audio-close') { stopAudioStream(m.id); return; }
  if (m.type === 'mic-open') {
    console.log('[MSG]', JSON.stringify(m).slice(0, 260));
    startMicStream(m.id, m.opts || {});
    return;
  }
  if (m.type === 'mic-close') { stopMicStream(m.id); return; }
  if (m.type === 'video-diagnostic') return;
  if (m.type === 'status' && m.status) {
    if (m.status.includes('蓝牙首批数据') || m.status.includes('iPhone已接受配件识别')) {
      advanceAuthStep('bt_connecting');
    }
    if (m.status.includes('MFi认证已通过')) {
      // MFi 会通过两次：第1次在蓝牙 iAP2，第2次在 5G 会话建立后；严格单调推进，绝不倒退
      if (STEP_RANK[authStep] < STEP_RANK.bt_done_wait_wifi) {
        advanceAuthStep('bt_done_wait_wifi');
        armMfiWatchdog();
      }
    }
    if (m.status.includes('已发送CarPlay参数')) {
      clearMfiWatchdog();
      if (STEP_RANK[authStep] < STEP_RANK.wifi_done_connecting) {
        advanceAuthStep('bt_done_wait_wifi');
        handoffSentAt = Date.now();
        midHandoffHealed = false;
      }
    }
    if (m.status.includes('网络控制连接')) {
      clearMfiWatchdog();
      advanceAuthStep('wifi_done_connecting');
    }
  }
  if (m.type === 'diagnostic' && m.status) {
    if (m.status.includes('CarPlay会话建立')) {
      clearMfiWatchdog();
      handoffSentAt = 0; midHandoffHealed = false;
      advanceAuthStep('wifi_done_connecting');
    } else if (m.status.includes('网络控制套接字关闭') || m.status.includes('CarPlay会话结束') || m.status.includes('网络交接超时')) {
      resetAuthState('session-drop');
    }
  }
  if (m.type === 'stopped' || m.type === 'disconnected') {
    resetAuthState('engine-' + m.type);
  }
  if (m.type === 'connected') {
    clearMfiWatchdog();
    handoffSentAt = 0; midHandoffHealed = false; handoffMisses = 0;
    advanceAuthStep('connected');
    setSessionFlag(true);
    setWlanScanPaused(true, 'carplay-connected', false);
    exec('hciconfig hci0 pscan', { timeout: 1500 }, () => {});
    claimCarAudioSource('session-connected', true);
  }
  console.log('[MSG]', JSON.stringify(m).slice(0, 300));
});
child.on('error', e => console.log('[ERR]', e.message));
let exiting = false;
function hardExit() {
  if (exiting) return;
  exiting = true;
  authStep = 'idle';
  cancelVolRamp();
  setSessionFlag(false);
  setStockMapPaused(false, 'session-exit');
  setWlanScanPaused(false, 'session-exit', true);
  releaseCarAudioSource();
  try { child && child.kill('SIGKILL'); } catch (e) {}
  try { gst && gst.kill('SIGKILL'); } catch (e) {}
  for (const id of [...audioStreams.keys()]) stopAudioStream(id);
  for (const id of [...micStreams.keys()]) stopMicStream(id);
  try { dbusMon && dbusMon.kill('SIGKILL'); } catch (e) {}
  try { ctrlSrv.close(); } catch (e) {}
  setTimeout(() => { try { process.kill(process.pid, 'SIGKILL'); } catch (e) {} }, 80);
}

child.on('exit', (c, s) => {
  console.log('[EXIT]', c, s);
  hardExit();
});

child.send({
  command: 'start',
  settings: {
    fps: CP_FPS,
    width: CP_WIDTH,
    height: CP_HEIGHT,
    wirelessMode: MODE,
    networkInterface: CP_NET_IF,
    targetBluetooth: MAC,
    ssid: CP_SSID,
    password: CP_PASS,
    accessPointMac: CP_AP_BSSID || undefined,
    channel: CP_CHANNEL,
    mediaVolume: 1,
    callVolume: 1,
  },
});

setInterval(() => {
  const now = Date.now(), dt = (now - lastStat) / 1000 || 1;
  const df = framesIn - lastFrames, db = vbytes - lastBytes;
  lastStat = now; lastFrames = framesIn; lastBytes = vbytes;
  curFps = Number((df / dt).toFixed(1));
  console.log('[stat] vis=' + (visible ? 1 : 0) + ' rev=' + (inReverse ? 1 : 0) + ' s360=' + (in360 ? 1 : 0)
    + ' vol=' + carMediaVol + '/' + carPhoneVol + ' astm=' + audioStreams.size + ' mic=' + micStreams.size
    + ' in=' + framesIn + ' out=' + framesOut + ' drop=' + dropped
    + ' | fps=' + curFps + ' vid=' + (db / 1024 / dt).toFixed(0) + 'KB/s'
    + ' | aud=' + audioPackets + '/' + audioBytes + 'B');
}, 5000);

// Wi-Fi 掉线快速自愈：
// 1) 已连入会话后若 AP 上连续 2 次检测不到手机 STA（不再死等 TCP ETIMEDOUT 30~60s），立即安全退出交由 host-loop v8 刷新 BSS 并秒级就绪
// 2) 收到「已发送CarPlay参数」后若 12s 内 AP 仍无任何 STA，当场刷新一次 BSS（无需等 45s 超时）
let emptyStaTicks = 0;
let everSawSta = false;
let handoffSentAt = 0;
let midHandoffHealed = false;
if (MODE === 'hotspot' && CP_NET_IF.startsWith('p2p-') && fs.existsSync('/usr/bin/wl')) {
  setInterval(() => {
    if (exiting) return;
    if (!sessionConnected) {
      emptyStaTicks = 0; everSawSta = false;
      if (handoffSentAt && !midHandoffHealed && Date.now() - handoffSentAt > 12000) {
        try {
          const out = execSync('/usr/bin/wl -i ' + CP_NET_IF + ' assoclist', { timeout: 1500 }).toString();
          if (!/assoclist\s+[0-9A-Fa-f:]{17}/.test(out)) {
            midHandoffHealed = true;
            handoffMisses++;
            const force20 = handoffMisses >= 2 ? 'FORCE_BW_20=1 ' : '';
            console.log('[heal] no STA 12s after iAP2 handoff (miss #' + handoffMisses + ') -> live BSS refresh ' + (force20 ? '(fallback 20MHz)' : '(auto)'));
            execSync(force20 + 'sh /data/linuxplay/ap-no-internet.sh', { timeout: 6000 });
          }
        } catch (e) {}
      }
      return;
    }
    try {
      const out = execSync('/usr/bin/wl -i ' + CP_NET_IF + ' assoclist', { timeout: 1500 }).toString();
      if (/assoclist\s+[0-9A-Fa-f:]{17}/.test(out)) {
        everSawSta = true;
        emptyStaTicks = 0;
      } else if (everSawSta) {
        emptyStaTicks++;
        if (emptyStaTicks >= 2) {
          console.log('[heal] AP STA vanished for ' + (emptyStaTicks * 3) + 's -> fast recycle for clean BSS & instant reconnect');
          try { child && child.kill('SIGTERM'); } catch (e) {}
          hardExit();
        }
      }
    } catch (e) {}
  }, 3000);
}

setTimeout(() => {
  console.log('[host] timeout, stopping');
  try { child.kill(); } catch (e) {}
  try { gst && gst.kill('SIGKILL'); } catch (e) {}
  process.exit(0);
}, SECS * 1000);
