// host_er6.js —— 荣威 ei6 专用 CarPlay 宿主(独立于 er6/linuxplay/host_er6.js)
// 沿用 ei6 已部署的运行文件名，源码单独维护在本目录。
// 用法: node host_er6.js <iPhone_MAC> <ssid> <password> [secs] [width] [height]
const { fork, spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');

const DATA = '/data/carplay/data';
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
const MAC = (process.argv[2] || '').toUpperCase();
const SSID = process.argv[3] || '';
const PASSWORD = process.argv[4] || process.env.ER6_WIFI_PASSWORD || '';
delete process.env.ER6_WIFI_PASSWORD;
const SECS = parseInt(process.argv[5] || '3600', 10);
const daily = process.env.ER6_DAILY === '1';
let receivedDailyFrame = false;
const WIDTH = parseInt(process.argv[6] || '960', 10);    // ER6 竖屏主输出 960x1280(HDMI-A-1)
const HEIGHT = parseInt(process.argv[7] || '1280', 10);
// 网络模式可配置: 默认 lan+wlan0(车机连iPhone热点); 热点模式设 ER6_WIRELESS_MODE=hotspot + ER6_NET_IF=热点接口
const WIRELESS_MODE = process.env.ER6_WIRELESS_MODE || 'lan';
const NET_IF = process.env.ER6_NET_IF || 'wlan0';
const CHANNEL = parseInt(process.env.ER6_CHANNEL || '6', 10);   // 热点实际信道(5GHz=149)
// 请求给 iPhone 的帧率上限 (30/60/90/120)。60 需要手机和 Wi-Fi 余量支持; 默认 30。
const FPS = (function () {
  const v = parseInt(process.env.ER6_FPS || '30', 10);
  return [30, 60, 90, 120].indexOf(v) >= 0 ? v : 30;
})();
// 帧节奏平滑: iPhone 来帧可能成簇/忽快忽慢, 用小队列按平均到帧间隔均匀释放到解码器,
// 减少突发帧紧跟、随后空档造成的视觉抖动。环境变量 ER6_FRAME_PACE=0 可关闭。
const FRAME_PACE = process.env.ER6_FRAME_PACE !== '0';
if (!MAC) { console.log('[host] 需要 iPhone MAC 参数'); process.exit(1); }

process.env.WINPLAY_DATA = DATA;
process.env.WINPLAY_RESOURCES = '/data/carplay/app/resources';
process.env.LINUXPLAY_STORAGE_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.WINPLAY_NATIVE = '/data/linuxplay/linux-platform-er6.pl';

// ---------- GStreamer 渲染管线(ER6 插件与 MG6 相同: ducatih264decvpe + waylandsink) ----------
const env = Object.assign({}, process.env, {
  XDG_RUNTIME_DIR: '/data/wayland',
  WAYLAND_DISPLAY: 'wayland-0',
});
// gst waylandsink 被 SIGKILL 结束时会留下 /tmp/wayland-shm-0-* 共享内存文件;
// /tmp 只有 100MB(tmpfs), 多次切换后会被占满并让新 waylandsink SIGBUS。
// 仅清理没被任何进程打开的残留文件, 不 unlink 正在使用的 main/overlay 共享内存。
function cleanupWaylandShm(why) {
  try {
    const isShmName = n => n.indexOf('wayland-shm-0-') === 0 || n.indexOf('wlbtn-') === 0;
    const all = fs.readdirSync('/tmp').filter(isShmName);
    if (!all.length) return;
    const used = new Set();
    let pids = [];
    try { pids = fs.readdirSync('/proc').filter(n => /^\d+$/.test(n)); } catch (e) {}
    for (const pid of pids) {
      let fds = [];
      try { fds = fs.readdirSync('/proc/' + pid + '/fd'); } catch (e) { continue; }
      for (const fd of fds) {
        try {
          const target = fs.readlinkSync('/proc/' + pid + '/fd/' + fd);
          const base = target.slice(target.lastIndexOf('/') + 1).replace(/ \(deleted\)$/, '');
          if (isShmName(base)) used.add(base);
        } catch (e) {}
      }
    }
    let n = 0;
    for (const name of all) {
      if (used.has(name)) continue;
      try { fs.unlinkSync('/tmp/' + name); n++; } catch (e) {}
    }
    if (n) console.log('[shm] cleaned stale wayland shm files=' + n + (why ? ' (' + why + ')' : ''));
  } catch (e) {}
}

// ---------- 悬浮切换按钮(叠在 CarPlay 画面右侧中部, 点它切回原厂车机) ----------
// gdkpixbufoverlay 用透明 PNG 叠加; 触摸命中热区由宿主自己消费(不转发给 iPhone)。
const SWITCH_BTN_PNG = '/data/linuxplay/switch_btn_full.png';
const SWITCH_BTN_RAW = '/data/linuxplay/switch_btn_full.raw';
const SWITCH_OVERLAY_BIN = '/data/linuxplay/switch_overlay';
const BTN_W = 64, BTN_H = 144;
const BTN_X = WIDTH - BTN_W;
const BTN_Y = Math.round((HEIGHT - BTN_H) / 2);
// 悬浮按钮热区: 紧贴可见按钮(896..959, 568..711), 四边只留约16px余量;
// 与原生 switch_overlay 的 Wayland input region 完全一致(x880..960, y552..728)。
// 旧热区 x800..960,y480..760 过大, 右侧地图/原厂界面普通触摸会被误判成切换按钮。
const BTN_HOT = { x: BTN_X - 16, y: BTN_Y - 16, w: BTN_W + 16, h: BTN_H + 32 };
// 本车 gdk-pixbuf 2.30 无 PNG loader, videomixer 又因解码器 caps 缺 PAR 无法协商;
// 改用独立 Wayland 悬浮层: 第二个 waylandsink 进程显示透明整屏 PNG(按钮在右侧),
// 不参与主视频解码管线, 不影响 CarPlay 帧率; 主链保持纯 waylandsink。
// 原生 Wayland 悬浮层: 960x1280 透明层, input region 只含按钮热区, 其余触摸穿透给原厂 HMI。
let useNativeOverlay = fs.existsSync(SWITCH_BTN_RAW) && fs.existsSync(SWITCH_OVERLAY_BIN);
// overlayEnabled: 任一悬浮方案可用即启用; overlayActive 仅表示进程存活, 不再作为触摸命中条件(避免重启空窗吞点击)。
let overlayEnabled = useNativeOverlay || fs.existsSync(SWITCH_BTN_PNG);
let overlayActive = false;
let btnProc = null, btnTimer = null;

// 主视频管线: 实车验证过的纯解码+显示组合(不要加 videoscale/capsfilter/videomixer)
function buildPipeline() {
  return [
    '-q',
    'fdsrc', '!',
    'video/x-h264,stream-format=byte-stream', '!',
    'h264parse', '!',
    'ducatih264decvpe', '!',
    'videoconvert', '!',
    'waylandsink', 'sync=false',
  ];
}
function btnAlive() {
  return !!(btnProc && btnProc.exitCode === null && btnProc.signalCode === null);
}
function stopOverlayProc(reason) {
  if (btnTimer) { clearTimeout(btnTimer); btnTimer = null; }
  const proc = btnProc;
  btnProc = null;
  overlayActive = false;
  if (proc) {
    console.log('[btn] overlay surface stop pid=' + proc.pid + (reason ? ' (' + reason + ')' : ''));
    try { proc.kill('SIGKILL'); } catch (e) {}
  }
}
function startOverlayProc(delayMs) {
  if (!overlayEnabled || shuttingDown) return;
  if (btnAlive() || btnTimer) return;
  const spawnNow = () => {
    btnTimer = null;
    if (!overlayEnabled || shuttingDown || btnAlive()) return;
    const args = useNativeOverlay ? [SWITCH_BTN_RAW] : [
      '-q', 'filesrc', 'location=' + SWITCH_BTN_PNG, '!', 'pngdec', '!', 'imagefreeze', '!',
      'videoconvert', '!', 'video/x-raw,format=BGRA,framerate=1/1', '!', 'waylandsink', 'sync=true',
    ];
    const bin = useNativeOverlay ? SWITCH_OVERLAY_BIN : 'gst-launch-1.0';
    cleanupWaylandShm('overlay start');
    try {
      const proc = spawn(bin, args, { env, stdio: 'ignore' });
      btnProc = proc;
      overlayActive = true;
      console.log('[btn] overlay surface started pid=' + proc.pid + ' mode=' + (useNativeOverlay ? 'native-wayland' : 'gst') + ' hot=' + JSON.stringify(BTN_HOT));
      proc.on('error', e => {
        console.log('[btn] overlay spawn error ' + e.message);
        if (btnProc === proc) { btnProc = null; overlayActive = false; }
      });
      proc.on('exit', (c, s) => {
        if (btnProc !== proc) return;
        btnProc = null; overlayActive = false;
        console.log('[btn] overlay surface exited code=' + c + ' signal=' + s);
        if (!shuttingDown && overlayEnabled) startOverlayProc(1200);
      });
    } catch (e) {
      console.log('[btn] overlay start failed ' + e.message);
      overlayActive = false;
    }
  };
  if (delayMs && delayMs > 0) btnTimer = setTimeout(spawnNow, delayMs);
  else spawnNow();
}

let gst = null;
let gstGen = 0, gstRestartAt = 0, gstSpawnCount = 0;
let spsPps = null;
let gstReady = false;   // 新管道 SPS/PPS 已送达后才放行帧队列
let headerPending = false;  // 本代头帧待写: 由 pump 统一写(计入背压), 防重复推送
let overlayRaisedGen = 0;
// 主视频 waylandsink 的首帧真正落到屏幕后, 重建一次悬浮层, 保证按钮始终压在视频上层。
// (固定 1.4s 延时在主画面 map 较慢时会先起悬浮层, 随后主画面把它盖住 -> 按钮“有时消失”)
function raiseOverlayAfterVideo(gen) {
  if (overlayRaisedGen === gen) return;
  overlayRaisedGen = gen;
  setTimeout(() => {
    if (shuttingDown || gen !== gstGen || viewMode !== 'carplay' || !gstAlive()) return;
    stopOverlayProc('raise above video');
    startOverlayProc(useNativeOverlay ? 60 : 150);
  }, 900);
}
// 原厂 HMI 点开会新映射窗口盖到悬浮层上方 -> 按钮被“埋”住看不见。
// 原厂模式下每次非按钮触摸松手后重建一次悬浮层, 重新映射到最顶层(空闲时不重建, 避免按钮周期性闪烁)。
let overlayRaiseTimer = null;
function scheduleOverlayRaise() {
  if (!overlayEnabled || shuttingDown) return;
  if (overlayRaiseTimer) clearTimeout(overlayRaiseTimer);
  overlayRaiseTimer = setTimeout(() => {
    overlayRaiseTimer = null;
    if (shuttingDown || !overlayEnabled || viewMode !== 'factory') return;
    if (!btnAlive()) { startOverlayProc(0); return; }
    stopOverlayProc('raise above factory');
    startOverlayProc(useNativeOverlay ? 40 : 150);
  }, 1200);
}
// 显示模式: 'carplay' 显示 CarPlay 画面; 'factory' 停掉视频管道露出原厂界面
// (点画面悬浮按钮 / 手机网页按钮 切换; 切换期间帧照常 ACK 不阻塞 iPhone, 触摸不转发)
let viewMode = 'carplay';
let btnTouch = false, suppressTouchSync = false;   // 触摸落在悬浮按钮热区时的宿主消费标记
let touchDownPending = false;                      // 等 SYN_REPORT 时用本帧最新 X/Y 判断按钮命中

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
  if (shuttingDown || viewMode === 'factory') return;
  if (daily && !receivedDailyFrame) return;
  if (!configured || gstAlive()) return;
  if (gstFailures >= 4) { console.error('[gst] retry limit'); stopHost(1); return; }
  const now = Date.now();
  if (now - gstRestartAt < 1500) return;
  gstRestartAt = now;
  console.log('[gst] watchdog respawn');
  try { if (gst && !gst.killed) gst.kill('SIGKILL'); } catch (e) {}
  gst = null;
  startGst();
}
let gstFailures = 0;
function startGst() {
  const myGen = ++gstGen;
  gstReady = false; paused = false; pausedAt = 0;
  headerPending = true;   // 本代管道: pump 先补头帧再放队列(不在此直写, 计入背压)
  // 不在这里杀悬浮层: 让按钮在切回 CarPlay/解码重启期间继续显示(原生层可穿透触摸);
  // 新主画面 surface map 后由 raiseOverlayAfterVideo 重建一次置顶。
  cleanupWaylandShm('startGst');
  const _gp = buildPipeline();
  gst = spawn('gst-launch-1.0', _gp, { env, stdio: ['pipe', 'inherit', 'pipe'] });
  console.log('[gst] start pid=' + gst.pid + ' gen=' + myGen);
  gst.on('error', e => console.log('[gst] spawn error ' + e.message));
  gst.on('exit', (c, s) => {
    console.log('[gst] exit code=' + c + ' signal=' + s + ' gen=' + myGen);
    if (shuttingDown) return;   // 退出流程中不复活
    if (gstGen !== myGen) return;   // 旧管道回调
    gst = null; gstReady = false;
    if (viewMode === 'factory') return;   // 切到原厂的主动退出: 不复活
    gstFailures++;
    ensureGst();
  });
  gst.stdin.on('error', e => console.log('[gst] stdin ' + e.message));
  gst.stdin.on('drain', () => {
    if (gstGen !== myGen) return;   // 旧管道事件不污染新状态
    paused = false; pausedAt = 0; pump();
  });
  gst.stderr.on('data', d => {
    const t = d.toString().trim();
    if (!t) return;
    console.log('[gst] ' + t.slice(0, 300));
    try { fs.appendFileSync('/tmp/gst.err', Date.now() + ' ' + t.slice(0, 500) + '\n'); } catch (e) {}
  });
  setTimeout(() => {
    if (gstGen !== myGen) return;
    // 管道就绪: 头帧由 pump 按背压写出, 之后按序 drain 队列
    gstReady = true; pump();
  }, 150);
  // 主 waylandsink surface 创建后再起悬浮层, 保证按钮在最上层
  setTimeout(() => {
    if (shuttingDown || gstGen !== myGen) return;
    if (viewMode === 'factory' || (viewMode === 'carplay' && gstAlive())) startOverlayProc(0);
  }, 1400);
}

let framesIn = 0, framesOut = 0, dropped = 0, lengthSize = 4, configured = false;
let viewSwitchAt = 0, viewFirstFramePending = false;
let vbytes = 0, lastStat = Date.now(), lastFrames = 0, lastBytes = 0;
let child = null;
let vq = [], vqBytes = 0, paused = false, pausedAt = 0;
const VQ_MAX_BYTES = 12 * 1024 * 1024;
// 帧节奏平滑(低延迟型): 只推迟"来得过早"的突发帧, 按近期平均到帧间隔释放;
// 到帧变慢时 max(now, paceNextAt) 自动重置, 不累计延迟。
let paceInterval = 42, paceNextAt = 0, paceTimer = null;
let paceWinStart = 0, paceWinFrames = 0;
function clearPaceTimer() {
  if (paceTimer) { clearTimeout(paceTimer); paceTimer = null; }
}
function armPaceTimer(ms) {
  if (paceTimer) return;
  paceTimer = setTimeout(() => { paceTimer = null; pump(); }, Math.max(1, Math.round(ms)));
}
function noteFrameArrival(now) {
  if (!FRAME_PACE) return;
  if (!paceWinStart) { paceWinStart = now; paceWinFrames = 0; return; }
  paceWinFrames++;
  if (paceWinFrames >= 12) {
    const sample = (now - paceWinStart) / paceWinFrames;
    const clamped = Math.max(20, Math.min(80, sample));
    paceInterval = Math.round((paceInterval * 0.7 + clamped * 0.3) * 10) / 10;
    paceWinStart = now; paceWinFrames = 0;
  }
}

function ackVideo(item) {
  if (!item || item.frameId === undefined) return;
  try {
    child && child.send({
      command: 'video-ack',
      frameId: item.frameId,
      generation: item.generation,
      decoderQueueSize: vq.length,
    });
  } catch (e) { console.log('[ack] fail', e.message); }
}
function pump() {
  if (paused || !gstReady || !gstAlive()) return;   // 背压: 未 drain 前一律不再写
  const proc = gst;
  const myGen = gstGen;
  if (headerPending) {
    headerPending = false;
    if (spsPps) {
      let ok = true;
      try {
        ok = proc.stdin.write(spsPps, err => {
          if (gstGen !== myGen) return;
          if (err) console.log('[gst] header err', err.message);
        });
      } catch (e) { return; }
      if (!ok) { paused = true; pausedAt = Date.now(); return; }   // 头帧也计入背压, 待本代 drain
    }
  }
  while (vq.length && gst === proc && gstGen === myGen) {
    if (FRAME_PACE) {
      const nowP = Date.now();
      if (paceNextAt > nowP) { armPaceTimer(paceNextAt - nowP); return; }
    }
    const item = vq.shift();
    vqBytes -= item.buf.length;
    let ok = true;
    try {
      ok = proc.stdin.write(item.buf, err => {
        if (gstGen !== myGen) { ackVideo(item); return; }  // 旧管道回调: 只补 ACK 不动新计数
        if (err) { dropped++; console.log('[gst] write err', err.message); }
        else {
          framesOut++;
          if (viewFirstFramePending) {
            viewFirstFramePending = false;
            console.log('[view] first frame written after switch +' + (Date.now() - viewSwitchAt) + 'ms');
          }
          raiseOverlayAfterVideo(myGen);
          if (!connected && !shuttingDown &&
              (!Number.isInteger(item.generation) || item.generation === videoGen)) {
            connected = true;
            startTouch();
            scheduleAudioPrewarm('first-frame', 450);
            console.log('[host] first video frame written to decoder');
          }
        }
        ackVideo(item);
      });
    } catch (e) {
      dropped++; ackVideo(item);
      return;
    }
    if (!ok) { paused = true; pausedAt = Date.now(); return; }
    if (FRAME_PACE) {
      const nowN = Date.now();
      // 正常按平均帧间隔释放, 平滑节奏; 队列超过2帧时用短间隔(约10ms)快速追赶, 避免延迟堆积和突发写入背压
      const iv = vq.length > 2 ? Math.max(8, Math.min(12, paceInterval * 0.25)) : paceInterval;
      paceNextAt = Math.max(nowN, paceNextAt) + iv;
      if (vq.length) { armPaceTimer(paceNextAt - nowN); return; }
    }
  }
}
function writeBuf(buf, frameId, generation) {
  if (!gstAlive()) {
    // 解码进程重启窗口: 帧入队(超上限自动淘汰最旧), 不直接丢弃;
    // 新管道就绪后先补 SPS/PPS 再按序 drain。
    ensureGst();
  }
  if (buf.length > VQ_MAX_BYTES) { dropped++; ackVideo({ frameId, generation }); return; }
  while (vqBytes + buf.length > VQ_MAX_BYTES && vq.length) {
    const old = vq.shift();
    if (old) { vqBytes -= old.buf.length; dropped++; ackVideo(old); }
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
// 视频代次: 引擎 videoGate 每次 configure 递增 generation 并随 config/frame 下发。
// 断线重配时新代清旧队列(逐帧 ACK), 过时代的 frame/config 不进当前解码。
// 兼容: generation 缺失(旧引擎/模拟测试)按当代处理, 不拒绝。
let videoGen = 0;
let shuttingDown = false;   // 退出流程中: 停止日常处理, 禁止任何重启
let statTimer = null, firstFrameTimer = null, lifeTimer = null;
let keyFd = -1;
function onConfig(data, generation) {
  if (shuttingDown) return;
  const b = toBuf(data);
  if (b.length < 7 || b[0] !== 1) { console.log('[cfg] not avcC, len=' + b.length); return; }
  if (Number.isInteger(generation) && generation < videoGen) {
    console.log('[cfg] stale config gen=' + generation + ' < ' + videoGen + ', ignored');
    return;
  }
  // 完整解析到局部变量并验证后, 才提交 lengthSize/spsPps —— 截断配置
  // 不得毁掉当前已知可用状态。
  const candLengthSize = (b[4] & 0x03) + 1;
  const chunks = [];
  let p = 5, ok = true, nSpsSeen = 0, nPpsSeen = 0;
  if (p >= b.length) ok = false;
  const nSps = ok ? (b[p++] & 0x1f) : 0;
  for (let i = 0; ok && i < nSps; i++) {
    if (p + 2 > b.length) { ok = false; break; }
    const len = b.readUInt16BE(p); p += 2;
    if (len <= 0 || p + len > b.length) { ok = false; break; }
    chunks.push(startCode(b.subarray(p, p + len))); p += len; nSpsSeen++;
  }
  if (ok && p < b.length) {
    const nPps = b[p++];
    for (let i = 0; ok && i < nPps; i++) {
      if (p + 2 > b.length) { ok = false; break; }
      const len = b.readUInt16BE(p); p += 2;
      if (len <= 0 || p + len > b.length) { ok = false; break; }
      chunks.push(startCode(b.subarray(p, p + len))); p += len; nPpsSeen++;
    }
  } else ok = false;
  if (!ok || nSpsSeen < 1 || nPpsSeen < 1) {
    console.log('[cfg] avcC invalid/truncated (sps=' + nSpsSeen + ' pps=' + nPpsSeen + '), keeping previous state');
    return;
  }
  const newGen = Number.isInteger(generation) ? generation : videoGen;
  const genChanged = newGen !== videoGen;
  videoGen = newGen;
  lengthSize = candLengthSize;
  spsPps = Buffer.concat(chunks);
  configured = true;
  if (genChanged) {
    // 新代: 旧代积压帧不得交给新 SPS/PPS —— 清空并逐帧 ACK
    while (vq.length) {
      const old = vq.shift();
      vqBytes -= old.buf.length;
      dropped++;
      ackVideo(old);
    }
    clearPaceTimer();
    paceNextAt = 0; paceWinStart = 0; paceWinFrames = 0;
    console.log('[cfg] new generation ' + newGen + ', stale queue flushed');
  }
  ensureGst();
  // 头帧只经 headerPending 由 pump 统一写(计入背压), 不入帧队列,
  // 避免 onConfig 与重启定时器对同一头帧重复推送。
  headerPending = true;
  pump();
  console.log('[cfg] avcC committed gen=' + videoGen + ' lenSize=' + lengthSize + ' sps=' + nSpsSeen + ' pps=' + nPpsSeen + ' headerBytes=' + spsPps.length);
}
function onFrame(data, frameId, generation) {
  if (shuttingDown) { dropped++; ackVideo({ frameId, generation }); return; }
  if (viewMode !== 'carplay') { dropped++; ackVideo({ frameId, generation }); return; }  // 原厂界面模式: 不排队不写解码器
  if (!configured || (Number.isInteger(generation) && generation !== videoGen)) {
    if (configured && Number.isInteger(generation) && generation > videoGen) {
      // 引擎 videoGate.recover() 提升了代次但可能没重发 config(同一路视频流, SPS/PPS 不变):
      // 直接采纳更大代次, 否则新帧会全部被当作过期帧丢弃、画面冻结。
      console.log('[cfg] adopt frame generation ' + generation + ' (was ' + videoGen + ')');
      videoGen = generation;
    } else {
      // 未配置或代次不符时仍回复 ACK，避免堵住引擎。
      dropped++;
      ackVideo({ frameId, generation });
      return;
    }
  }
  const b = toBuf(data);
  if (!b.length) { dropped++; ackVideo({ frameId, generation }); return; }
  framesIn++;
  vbytes += b.length;
  noteFrameArrival(Date.now());
  let p = 0;
  const parts = [];
  while (p + lengthSize <= b.length) {
    let len;
    if (lengthSize === 4) len = b.readUInt32BE(p);
    else if (lengthSize === 2) len = b.readUInt16BE(p);
    else if (lengthSize === 1) len = b[p];
    else len = (b[p] << 8) | b[p + 1];
    p += lengthSize;
    if (len <= 0 || p + len > b.length) { parts.length = 0; break; }
    parts.push(startCode(b.subarray(p, p + len)));
    p += len;
  }
  if (daily && !receivedDailyFrame) {
    const annexB = b.length >= 4 && b[0] === 0 && b[1] === 0 &&
      (b[2] === 1 || (b[2] === 0 && b[3] === 1 && b.length > 4));
    if ((!parts.length || p !== b.length) && !annexB) {
      dropped++; ackVideo({ frameId, generation }); return;
    }
    receivedDailyFrame = true;
  }
  writeBuf(parts.length === 0 ? b : Buffer.concat(parts), frameId, generation);
}

let lastOutSeen = -1, lastOutChangeAt = Date.now(), stallRestarts = 0;
const watchdogTimer = setInterval(() => {
  if (shuttingDown) return;
  if (!gstAlive()) { ensureGst(); return; }
  if (viewMode !== 'carplay') return;
  const now = Date.now();
  if (framesOut !== lastOutSeen) { lastOutSeen = framesOut; lastOutChangeAt = now; stallRestarts = 0; return; }
  // 进程活着但长时间没有任何帧写出(管线/背压假死): 有限次主动重建并请求关键帧
  if (connected && framesIn > 0 && now - lastOutChangeAt > 12000 && stallRestarts < 2) {
    stallRestarts++;
    console.log('[gst] watchdog stalled ' + (now - lastOutChangeAt) + 'ms, force restart #' + stallRestarts);
    forceRestartGst('watchdog stalled');
    sendKeyframeRequest();
    lastOutChangeAt = now;
  }
}, 2000);

// ---------- 音频: AAC-LC 48k -> ADTS -> faad -> pulsesink(ER6 默认 sink hw:3,0 与 MG6 相同) ----------
const audioEnv = Object.assign({}, env, {
  PULSE_SERVER: process.env.PULSE_SERVER || 'unix:/run/pulse/native',
  PULSE_PROP: 'application.name=carplay media.role=music',
});
// opus_helper/aplay 直连 ALSA default, 不需要 PulseAudio
const opusEnv = Object.assign({}, env, { PULSE_SERVER: '' });
// ER6 pulse 的 stream-restore 可能把新流恢复成静音(历史静音记忆)。
// 启动后轮询几次, 只对"本进程音频管道"的流做一次性解除初始静音;
// 一旦处理过(或确认未静音)即停止, 之后用户手动静音不再干预。
let unmuteTimer = null, unmuteDone = false, unmuteTries = 0;
function startUnmuteLoop() {
  if (shuttingDown || unmuteTimer || unmuteDone) return;
  const { exec } = require('node:child_process');
  const pulseEnv = Object.assign({}, process.env, { PULSE_SERVER: audioEnv.PULSE_SERVER });
  unmuteTimer = setInterval(() => {
    if (unmuteDone || ++unmuteTries > 5) { clearInterval(unmuteTimer); unmuteTimer = null; return; }
    exec('pactl list sink-inputs', { env: pulseEnv, timeout: 5000 }, (err, out) => {
      if (err || !out) return;
      const blocks = out.split('Sink Input #');
      for (const b of blocks) {
        // 实车 PulseAudio 字段是 application.process.id(不是 pid)
        if (!b.includes('application.process.id = "' + (audioGst && audioGst.pid) + '"')) continue;
        const id = parseInt(b, 10);
        if (!Number.isInteger(id)) continue;
        if (/Mute: yes/.test(b)) {
          exec('pactl set-sink-input-mute ' + id + ' 0', { env: pulseEnv, timeout: 5000 }, err => {
            if (err) console.error('[audio] initial unmute failed for sink-input', id, err.message);
            else console.log('[audio] initial unmute sink-input', id);
          });
        }
        unmuteDone = true;   // 只处理一次, 尊重之后的用户静音
        clearInterval(unmuteTimer); unmuteTimer = null;
        return;
      }
    });
  }, 3000);
}
// ER6 实测: card 3 (HERO-HOSTIOSD0, PulseAudio 默认 sink hw_3_0) 无声;
// card 0 (HERO-IIS0 = ALSA default) 有声。MG6 CarLife 的 AUD_DEV=default 正是它。
// 因此绕过 PulseAudio 直连 ALSA default(既有 MG6 参考, 也避开 stream-restore 静音)。
const EQ_FREQS = [29, 59, 119, 237, 474, 947, 1889, 3770, 7523, 15011];
const EQ_PRESETS = {
  flat: { name: '原声', bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  pop: { name: '流行', bands: [-1, 1, 3, 4, 2, 0, -1, 1, 2, 2] },
  rock: { name: '摇滚', bands: [3, 3, 1, 0, -1, -1, 0, 2, 3, 4] },
  vocal: { name: '人声', bands: [-3, -2, 0, 2, 4, 4, 3, 1, 0, -1] },
  bass: { name: '低音', bands: [5, 4, 3, 1, 0, 0, 0, 0, 0, 0] },
  treble: { name: '高音', bands: [0, 0, 0, 0, 0, 1, 2, 3, 4, 5] },
};
const EQ_PATH = '/data/linuxplay/eq.json';
const EQ_MIN = -12, EQ_MAX = 12;
function eqClamp(v) {
  v = Number(v);
  if (!Number.isFinite(v)) return 0;
  v = Math.round(v * 2) / 2;
  return Math.max(EQ_MIN, Math.min(EQ_MAX, v));
}
let eqPluginChecked = false, eqPluginUsable = false;
function eqPluginAvailable() {
  if (eqPluginChecked) return eqPluginUsable;
  eqPluginChecked = true;
  try {
    execFileSync('gst-inspect-1.0', ['equalizer-10bands'], { stdio: 'ignore' });
    eqPluginUsable = true;
  } catch (e) {
    eqPluginUsable = false;
    console.log('[eq] equalizer-10bands unavailable; keeping flat output');
  }
  return eqPluginUsable;
}
let eqPreset = 'flat';
let eqBands = EQ_PRESETS.flat.bands.slice();
(function loadEq() {
  try {
    const j = JSON.parse(fs.readFileSync(EQ_PATH, 'utf8'));
    if (j && Array.isArray(j.bands) && j.bands.length === 10) {
      if (j.preset && EQ_PRESETS[j.preset]) { eqPreset = j.preset; eqBands = EQ_PRESETS[j.preset].bands.slice(); }
      else { eqPreset = 'custom'; eqBands = j.bands.map(eqClamp); }
    }
  } catch (e) {}
})();
function eqActive() { return eqBands.some(v => Math.abs(v) >= 0.05); }
if (eqActive() && !eqPluginAvailable()) {
  eqPreset = 'flat';
  eqBands = EQ_PRESETS.flat.bands.slice();
}
function eqState() {
  return { preset: eqPreset, bands: eqBands.slice(), freqs: EQ_FREQS, available: eqPluginAvailable(),
    presets: Object.keys(EQ_PRESETS).map(k => ({ key: k, name: EQ_PRESETS[k].name, bands: EQ_PRESETS[k].bands })) };
}
function saveEq() {
  try { fs.writeFileSync(EQ_PATH, JSON.stringify({ preset: eqPreset, bands: eqBands })); } catch (e) { console.log('[eq] save failed', e.message); }
}
// 媒体音频管线: faad 解码后经 10 段 GStreamer IIR 均衡器再进 alsasink; 全 0 时跳过插件减少 CPU。
function buildAudioPipe() {
  const pre = [
    '-q',
    'fdsrc', '!',
    'audio/mpeg,mpegversion=4,stream-format=adts,parsed=false', '!',
    'aacparse', '!',
    'faad', '!',
    'audioconvert', '!',
    'audioresample', '!',
  ];
  const post = [
    // 荣威 ei6 实测: alsasink 默认 buffer 200ms / period 10ms(480 帧) 在本车
    // snd_pcm_hw_start 报 -12(ENOMEM) 后卡死(音频管道 5s 被回收、无声音);
    // 300ms/75ms 又会把声音往后拖；80ms/20ms 已实测可正常打开并播完。
    // 配合首帧后预启动 gst 管道, 把开机/进程启动延迟从音频路径移除。
    'alsasink', 'device=default', 'sync=false', 'buffer-time=80000', 'latency-time=20000',
  ];
  if (!eqActive() || !eqPluginAvailable()) return pre.concat(post);
  const eq = ['equalizer-10bands'];
  for (let i = 0; i < 10; i++) eq.push('band' + i + '=' + Number(eqBands[i]).toFixed(2));
  eq.push('!');
  return pre.concat(eq, post);
}
function applyEq(nextPreset, nextBands, why) {
  let preset = null;
  let bands = null;
  if (nextPreset) {
    if (nextPreset === 'custom') {
      if (!Array.isArray(nextBands) || nextBands.length !== 10) return false;
      bands = nextBands.map(eqClamp);
      preset = 'custom';
    } else {
      if (!EQ_PRESETS[nextPreset]) return false;
      preset = nextPreset;
      bands = EQ_PRESETS[nextPreset].bands.slice();
    }
  } else if (Array.isArray(nextBands)) {
    if (nextBands.length !== 10) return false;
    bands = nextBands.map(eqClamp);
    preset = 'custom';
  } else return false;
  if (preset === 'custom') {
    for (const k of Object.keys(EQ_PRESETS)) {
      if (EQ_PRESETS[k].bands.every((v, i) => v === bands[i])) { preset = k; break; }
    }
  }
  if (bands.some(v => Math.abs(v) >= 0.05) && !eqPluginAvailable()) {
    console.log('[eq] non-flat preset refused because equalizer-10bands is unavailable');
    return false;
  }
  eqPreset = preset;
  eqBands = bands;
  saveEq();
  console.log('[eq] ' + (why || 'apply') + ' preset=' + eqPreset + ' bands=' + eqBands.join(','));
  // gst-launch 不能热改 band 属性: 重建媒体管道让新 EQ 生效(只影响音乐/视频音频)
  const hadActive = activeAudioId !== null;
  stopAudio();
  audioStartedOnce = false; audioRestarts = 0; audioGaveUp = false;
  if (!hadActive) scheduleAudioPrewarm('eq-change', 50);
  return true;
}
const AUDIO_PREWARM = process.env.ER6_AUDIO_PREWARM !== '0';
let audioGst = null, audioBytes = 0, audioRestarts = 0, audioGen = 0;
// 流生命周期: id -> {supported, active(null=未知/true/false=显式停用), activatedAt, packets, lastPacketAt}
// 支持判据: 媒体流 + AAC-LC + 48k + 双声道(真实成功轮同时存在 id1 主流/id2 缓冲流)。
const audioStreams = new Map();
let activeAudioId = null, audioSelectSeq = 0;
// 计数区分: 收到 / 未选中丢弃 / 不支持丢弃 / 无管道丢弃 / 背压丢弃 / 送入播放器
let audioRecv = 0, audioDropNotSelected = 0, audioDropUnsupported = 0, audioDropNoPipeline = 0, audioDropBackpressure = 0, audioDropDelay = 0, audioFed = 0;
const AUDIO_HOLD_MS = 400;   // 现流"仍在播"判据: 近 400ms 有包则保持, 不来回切
const AUDIO_RESTART_MAX = 8; // 同一活跃流的管道重启上限(连续收包同样受限)
const AUDIO_DRAIN_MAX_MS = 5000;  // 背压有界等待: 超时视为管道卡死, 杀掉走重启限额
// 正数会把媒体音频写入时间推后，只适合“声音比画面早”的情况；
// 如果声音已经比画面晚，应减小该值或改为延后视频。支持 /audio-delay?ms=N 热调参。
const AUDIO_DELAY_MAX_MS = 2000;
const AUDIO_DELAY_Q_MAX = 256;
let audioDelayMs = (() => {
  const v = parseInt(process.env.ER6_AUDIO_DELAY_MS || '25', 10);
  return Number.isFinite(v) ? Math.max(0, Math.min(AUDIO_DELAY_MAX_MS, v)) : 25;
})();
let audioPaused = false, audioPausedAt = 0, audioGaveUp = false;
let audioDelayQ = [], audioDelayTimer = null;

function isSupportedMedia(o) {
  return !!(o && o.media === true && o.codec === 'aac-lc' && o.clockRate === 48000 && o.channels === 2);
}
function eligible(s) {
  // 显式停用(active===false)必须优先于隐式历史状态(packets>0), 不得被回选
  return !!(s && s.supported && s.active !== false);
}
function selectActiveAudio() {
  const now = Date.now();
  let cur = activeAudioId !== null ? audioStreams.get(activeAudioId) : null;
  if (cur && !eligible(cur)) { activeAudioId = null; cur = null; }
  if (cur && (now - cur.lastPacketAt) < AUDIO_HOLD_MS) {
    // 现流近几百毫秒仍有包: 保持, 后激活但无实际数据的流不得抢占
    if (!audioGst) startAudio();
    return;
  }
  let best = null;
  for (const [id, s] of audioStreams) {
    if (!eligible(s)) continue;
    if (best === null) { best = id; continue; }
    const bs = audioStreams.get(best);
    if ((s.packets > 0) !== (bs.packets > 0)) { if (s.packets > 0) best = id; continue; }
    if (s.packets > 0) { if (s.lastPacketAt > bs.lastPacketAt) best = id; }
    else if (s.activatedAt > bs.activatedAt) best = id;   // 都无包: 后激活者候选, 首包到达才开声
  }
  if (best === activeAudioId) return;   // 现流虽超时但仍是最佳: 保持, 避免无谓重启
  activeAudioId = best;
  if (best !== null) { audioRestarts = 0; audioGaveUp = false; audioStartedOnce = false; }
  console.log('[audio] active stream =', best);
  if (best === null) { stopAudio(); scheduleAudioPrewarm('audio-idle', 300); return; }
  // 不立即建管道: 等该流首包(onAudio 懒启动), 关闭后无包候选不会空转抢声
}
function stopAudio() {
  audioGen++;               // 作废旧管道回调/重启定时器
  audioRestartAt = 0;       // 作废待重启状态(新流首包可立即起)
  cancelAudioPrewarm();
  clearAudioDelayQueue();   // 丢弃尚未到播放时刻的缓冲包
  const proc = audioGst;
  audioGst = null;
  if (proc) { try { proc.kill('SIGKILL'); } catch (e) {} }
}
function adts(b) {
  const len = b.length + 7;
  const h = Buffer.alloc(7);
  h[0] = 0xFF; h[1] = 0xF1; h[2] = 0x4C;
  h[3] = 0x80 | ((len >> 11) & 0x03);
  h[4] = (len >> 3) & 0xFF;
  h[5] = ((len & 0x07) << 5) | 0x1F;
  h[6] = 0xFC;
  return Buffer.concat([h, b]);
}
// A/V 同步延迟队列: due=到达时刻+audioDelayMs, 每 5ms 把到期的 ADTS 帧写入解码管道。
// 正延迟只作用于媒体音频；导航/通话 Opus 走独立管道不受影响。
function clearAudioDelayQueue() {
  if (audioDelayQ.length) audioDelayQ.length = 0;
  if (audioDelayTimer) { clearInterval(audioDelayTimer); audioDelayTimer = null; }
}
function setAudioDelay(ms, why) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return false;
  const next = Math.max(0, Math.min(AUDIO_DELAY_MAX_MS, Math.round(n)));
  if (next === audioDelayMs) return true;
  const delta = next - audioDelayMs;
  for (const item of audioDelayQ) item.due += delta;
  audioDelayMs = next;
  console.log('[audio] delay -> ' + next + 'ms' + (why ? ' (' + why + ')' : ''));
  if (audioDelayQ.length) flushAudioDelayQueue();
  if (audioDelayQ.length) scheduleAudioDelayFlush();
  return true;
}
function flushAudioDelayQueue() {
  if (!audioDelayQ.length) {
    if (audioDelayTimer) { clearInterval(audioDelayTimer); audioDelayTimer = null; }
    return;
  }
  if (!audioGst || !audioGst.stdin.writable) {
    audioDropNoPipeline += audioDelayQ.length;
    clearAudioDelayQueue();
    return;
  }
  if (audioPaused) {
    const stuckFor = Date.now() - audioPausedAt;
    if (stuckFor > AUDIO_DRAIN_MAX_MS) {
      console.log('[audio] drain timeout', stuckFor + 'ms, recycling pipeline');
      const n = audioDelayQ.length;
      stopAudio();               // 同时清空延迟队列
      audioDropBackpressure += n;
      audioDropBackpressure++;
    }
    return;
  }
  const now = Date.now();
  while (audioDelayQ.length && audioDelayQ[0].due <= now) {
    if (!audioGst || !audioGst.stdin.writable) break;
    const item = audioDelayQ.shift();
    audioFed++;
    let ok = true;
    try { ok = audioGst.stdin.write(item.chunk); } catch (e) { ok = false; }
    if (!ok) { audioPaused = true; audioPausedAt = Date.now(); break; }
  }
  if (!audioDelayQ.length && audioDelayTimer) { clearInterval(audioDelayTimer); audioDelayTimer = null; }
}
function scheduleAudioDelayFlush() {
  if (!audioDelayTimer) audioDelayTimer = setInterval(flushAudioDelayQueue, 5);
}
// 重启限额与退避都内聚在 startAudio: 无论来自 exit 定时器还是 onAudio 连续收包,
// 同一活跃流的第 2 次及以后启动都算重启, 超限置 gaveUp(不再被包驱动绕过)。
// 退避: exit 后 600ms 内(或 drain 超时回收后)任何入口都不得提前重启;
// stopAudio 作废旧定时器(gen 递增)并清空退避, 让新流首包立即起。
let audioStartedOnce = false, audioRestartAt = 0, audioPrewarmTimer = null;
const AUDIO_RESTART_BACKOFF_MS = 600;
function cancelAudioPrewarm() {
  if (audioPrewarmTimer) { clearTimeout(audioPrewarmTimer); audioPrewarmTimer = null; }
}
// CarPlay 一建立视频就先把 AAC→alsasink 管道拉起来等待, 首包到来即解码,
// 消除每次播放临时 spawn gst/打开声卡造成的约 0.3~0.5s 声音滞后。
// 切原厂/通话/Opus 提示前都会取消并回收, 不长期占用声卡。
function scheduleAudioPrewarm(why, delay) {
  if (!AUDIO_PREWARM || shuttingDown || callActive || viewMode !== 'carplay' || audioGst || activeAudioId !== null || !connected) return;
  if (audioPrewarmTimer) return;
  audioPrewarmTimer = setTimeout(() => {
    audioPrewarmTimer = null;
    if (!AUDIO_PREWARM || shuttingDown || callActive || viewMode !== 'carplay' || audioGst || activeAudioId !== null || !connected) return;
    console.log('[audio] prewarm before playback (' + (why || 'schedule') + ')');
    startAudio(true);
  }, delay === undefined ? 500 : delay);
}
function startAudio(prewarm) {
  if (shuttingDown) return;
  if (callActive) return;   // 通话期间音乐让路, 待通话结束且媒体流回来再启动
  if (!prewarm) cancelAudioPrewarm();
  if (audioGst || (activeAudioId === null && !prewarm)) return;
  if (audioGaveUp) return;
  if (audioStartedOnce) {
    if (Date.now() < audioRestartAt) return;   // 退避期: 连续包不得绕过节流
    if (audioRestarts >= AUDIO_RESTART_MAX) {
      audioGaveUp = true;
      console.log('[agst] restart limit, giving up');
      return;
    }
    audioRestarts++;
  }
  audioStartedOnce = true;
  const myGen = ++audioGen;
  audioPaused = false; audioPausedAt = 0;
  audioGst = spawn('gst-launch-1.0', buildAudioPipe(), { env: audioEnv, stdio: ['pipe', 'inherit', 'inherit'] });
  audioGst.on('error', e => console.log('[agst] spawn error', e.message));
  audioGst.on('exit', (c, s) => {
    console.log('[agst] exit', c, s);
    if (audioGen !== myGen) return;          // 旧管道回调, 忽略
    audioGst = null;
    audioPaused = false;
    clearAudioDelayQueue();                  // 管道退出后旧延迟包不再有效
    if (shuttingDown) return;                // 退出流程中不复活
    if (activeAudioId !== null && !audioGaveUp) {
      audioRestartAt = Date.now() + AUDIO_RESTART_BACKOFF_MS;
      // 定时器只是唤醒; 是否到点/超限由 startAudio 统一裁决
      setTimeout(() => { if (!shuttingDown && audioGen === myGen && !audioGst && activeAudioId !== null) startAudio(); }, AUDIO_RESTART_BACKOFF_MS);
    }
  });
  audioGst.stdin.on('error', e => console.log('[agst] stdin', e.message));
  audioGst.stdin.on('drain', () => {
    if (audioGen !== myGen) return;          // 旧管道 drain 不污染新状态
    audioPaused = false;
  });
  console.log('[audio] pipeline started for stream', activeAudioId, 'delay=' + audioDelayMs + 'ms' + (prewarm ? ' (prewarm)' : ''));
  // 每条新管道一次"初始静音解除"机会(旧管道的处理结果不延续到新 PID);
  // 仍是一次性: 处理完即停, 不覆盖用户之后的手动静音。
  unmuteDone = false; unmuteTries = 0;
  startUnmuteLoop();
}
function onAudio(id, data) {
  audioRecv++;
  const s = audioStreams.get(id);
  if (!s || !s.supported) { audioDropUnsupported++; return; }
  // 通话会话期间不启动/恢复音乐管道(音频焦点让路)
  if (callActive) { audioDropCall++; s.lastPacketAt = Date.now(); return; }
  mediaPlayedAt = Date.now();
  s.packets++;
  s.lastPacketAt = Date.now();
  if (id !== activeAudioId) {
    if (!eligible(s)) { audioDropNotSelected++; return; }   // 明确停用/不支持: 迟到包忽略
    if (activeAudioId === null) {
      activeAudioId = id;
      audioRestarts = 0; audioGaveUp = false; audioStartedOnce = false;
      console.log('[audio] adopted stream', id, 'on first packet');
    } else {
      // 候选流收到包: 若现流已安静超过保持窗, 按"最近有包"重新选择(接入选中路径)
      const cur = audioStreams.get(activeAudioId);
      const curStale = !cur || !eligible(cur) || (Date.now() - cur.lastPacketAt) >= AUDIO_HOLD_MS;
      if (curStale) selectActiveAudio();
      if (id !== activeAudioId) { audioDropNotSelected++; return; }
    }
  }
  if (!audioGst) { startAudio(); }           // 受 gaveUp/限额约束, 不再绕过
  if (!audioGst || !audioGst.stdin.writable) { audioDropNoPipeline++; return; }
  if (audioPaused && Date.now() - audioPausedAt > AUDIO_DRAIN_MAX_MS) {
    // 背压超时: 管道卡死, 杀掉走重启限额(不隐式排队)
    const stuckFor = Date.now() - audioPausedAt;
    console.log('[audio] drain timeout', stuckFor + 'ms, recycling pipeline');
    stopAudio();
    audioDropBackpressure++;
    return;
  }
  const b = toBuf(data);
  if (s.packets === 1) console.log('[audio] first pkt stream', id, b.length, b.subarray(0, 16).toString('hex'));
  audioBytes += b.length;
  if (audioDelayMs > 0 || audioDelayQ.length) {
    // 即使延迟调到 0，只要旧队列尚未排空，新帧也继续排队，避免后到帧越过旧帧。
    if (audioDelayQ.length >= AUDIO_DELAY_Q_MAX) {
      audioDelayQ.shift();
      audioDropDelay++;
    }
    audioDelayQ.push({ due: Date.now() + audioDelayMs, chunk: adts(b) });
    scheduleAudioDelayFlush();
    return;
  }
  if (audioPaused) { audioDropBackpressure++; return; }
  audioFed++;
  let ok = true;
  try { ok = audioGst.stdin.write(adts(b)); } catch (e) { ok = false; }
  if (!ok) { audioPaused = true; audioPausedAt = Date.now(); }
}

// ---------- 通话/低延迟 Opus 下行 (telephony type 100, alt type 101; 48k 单声道) ----------
// 车机 GStreamer 无 opus 插件; 用静态交叉编译的 opus_helper(libopus 1.4) 解码成 PCM,
// 经 aplay 直写 ALSA default(card0 HERO-IIS0, 与音乐同一物理出声通道)。
const OPUS_HELPER = '/data/linuxplay/opus_helper';
const OPUS_DEC_CMD = OPUS_HELPER + ' decode | aplay -q -D default -f S16_LE -r 48000 -c 1 -t raw -';
// 通话回声消除: ER6_AEC=1 且 /data/linuxplay/aec_helper 存在时启用 (aec_helper 内部做
// Speex AEC: 下行 Opus 解码为 far-end, 麦克风 48k 单声道作 near-end -> 残留 PCM)。
const AEC_HELPER = '/data/linuxplay/aec_helper';
const AEC_FILTER_MS = String(parseInt(process.env.ER6_AEC_FILTER_MS || '300', 10) || 300);
const AEC_FAR_DELAY = String(parseInt(process.env.ER6_AEC_FAR_DELAY || '0', 10) || 0);
const AEC_PLAY_GAIN = String(parseInt(process.env.ER6_AEC_PLAY_GAIN || '150', 10) || 150);
const AEC_PLAY_CMD = ['-q', '-D', 'default', '-f', 'S16_LE', '-r', '48000', '-c', '1', '-t', 'raw', '-'];
let AEC_ACTIVE = false;
try { AEC_ACTIVE = process.env.ER6_AEC === '1' && fs.existsSync(AEC_HELPER); } catch (e) {}
const AEC_RATE = 48000;
const AEC_FRAME_BYTES = AEC_RATE * 20 / 1000 * 2;   // 20ms 48k mono s16le = 1920B
const opusStreams = new Map();   // id -> {supported, payloadType, active, packets, lastPacketAt, activatedAt}
let activeOpusId = null;
let opusProc = null, opusPaused = false, opusPausedAt = 0, opusGen = 0;
let aecPlayProc = null;      // AEC 模式下的 aplay (播放 aec_helper 解码出的下行 PCM)
let aecOutBuf = Buffer.alloc(0);   // aec_helper stdout 帧解析缓冲
let aecMicSt = null;         // 当前走 AEC 的 mic 状态 (最近一个 mic-open 且 AEC 在用时)
let opusStartedOnce = false, opusRestarts = 0, opusRestartAt = 0, opusGaveUp = false;
let opusRecv = 0, opusFed = 0, opusDropBP = 0, opusDropNS = 0;
const OPUS_RESTART_MAX = 8, OPUS_RESTART_BACKOFF_MS = 600, OPUS_DRAIN_MAX_MS = 5000;
// 音频焦点: payloadType 100 (telephony/speechRecognition) 视为通话会话, 音乐让路并记住之前状态;
// payloadType 101 (导航/提示 alt) 不打断音乐。
let callActive = false, prevMediaPlaying = false, musicSuspendedForCall = false;
let mediaPlayedAt = 0;   // 最近一次媒体管道在播/收包的时刻(用于判断通话前音乐是否在播)
let audioDropCall = 0;

function isSupportedOpus(o) {
  return !!(o && o.media === false && o.codec === 'opus' && o.clockRate === 48000 &&
            o.channels === 1 && (o.payloadType === 100 || o.payloadType === 101));
}
function recentMediaPacket() {
  const s = activeAudioId !== null ? audioStreams.get(activeAudioId) : null;
  return !!(s && s.lastPacketAt && (Date.now() - s.lastPacketAt) < 1500);
}
function onCallStart() {
  if (callActive) return;
  callActive = true;
  prevMediaPlaying = !!(audioGst || recentMediaPacket() || (Date.now() - mediaPlayedAt) < 3000);
  musicSuspendedForCall = true;
  console.log('[call] telephony opus active; wasMusicPlaying=' + prevMediaPlaying);
  if (audioGst) stopAudio();   // 音乐让路(若引擎已按 TEARDOWN 关流, 这里为空操作)
}
function onCallEndIfNoCallStreams() {
  for (const s of opusStreams.values()) if (s.payloadType === 100) return;
  if (!callActive) return;
  callActive = false;
  const was = prevMediaPlaying;
  prevMediaPlaying = false;
  musicSuspendedForCall = false;
  console.log('[call] telephony closed; prevMusic=' + was + ' (music resumes only when media session/packets return)');
  if (was) {
    // 重置媒体管道重启限额: 新/恢复的 102 流首包到达时 selectActiveAudio/onAudio 会懒启动
    audioGaveUp = false;
    selectActiveAudio();
  }
  scheduleAudioPrewarm('call-end', 900);
}
function killOpusProc(proc) {
  // sh -c 管道有子进程(opus_helper decode | aplay): 以进程组方式回收, 避免残留
  if (!proc) return;
  if (proc.pid) {
    try { process.kill(-proc.pid, 'SIGKILL'); } catch (e) {}
  }
  try { proc.kill('SIGKILL'); } catch (e) {}
}
// ---- aec_helper stdout 帧解析: [type:1B][len:4B BE][payload] ----
function aecHandleOut() {
  while (aecOutBuf.length >= 5) {
    const type = aecOutBuf[0];
    const len = aecOutBuf.readUInt32BE(1);
    if (len > 65535) { console.log('[aec] bad out len', len); aecOutBuf = Buffer.alloc(0); break; }
    if (aecOutBuf.length < 5 + len) break;
    const payload = aecOutBuf.subarray(5, 5 + len);
    aecOutBuf = aecOutBuf.subarray(5 + len);
    if (type === 1) {
      // 下行播放 PCM -> aplay
      if (aecPlayProc && aecPlayProc.stdin.writable) {
        try { aecPlayProc.stdin.write(payload); } catch (e) {}
      }
    } else if (type === 2 && aecMicSt) {
      feedEncPcm(aecMicSt, payload);
    }
  }
}
function startAecPlay() {
  if (aecPlayProc && procAlive(aecPlayProc)) return;
  aecPlayProc = null;
  const p = spawn('aplay', AEC_PLAY_CMD, { env: opusEnv, detached: true, stdio: ['pipe', 'inherit', 'pipe'] });
  aecPlayProc = p;
  console.log('[aec] aplay started pid=' + p.pid);
  p.on('error', e => console.log('[aec] aplay spawn error', e.message));
  p.stderr.on('data', d => { const t = d.toString().trim(); if (t) console.log('[aec] aplay: ' + t.slice(0, 200)); });
  p.stdin.on('error', e => console.log('[aec] aplay stdin', e.message));
  // 只清理自己: 旧 aplay 的延迟 exit 事件不能把新 aplay 的引用清空, 否则新进程会成为占住
  // ALSA /dev/snd/pcmC0D0p 的孤儿, 之后音乐/通话都报 Device busy 导致全车无声音。
  p.on('exit', (c, s) => {
    console.log('[aec] aplay exit pid=' + p.pid, c, s);
    if (aecPlayProc === p) aecPlayProc = null;
  });
}
function stopAecPlay() {
  const p = aecPlayProc;
  aecPlayProc = null;
  if (!p) return;
  console.log('[aec] aplay stop pid=' + p.pid);
  if (p.pid) { try { process.kill(-p.pid, 'SIGKILL'); } catch (e) {} }
  try { p.kill('SIGKILL'); } catch (e) {}
}
function stopOpus() {
  opusGen++;                  // 作废旧管道回调/重启定时器
  opusRestartAt = 0;
  opusPaused = false;
  const proc = opusProc;
  opusProc = null;
  killOpusProc(proc);
  stopAecPlay();
}
function startOpus() {
  if (shuttingDown) return;
  if (opusProc || activeOpusId === null) return;
  // 预启动的空闲音乐管道会让 aplay 打不开 ALSA default; 播放提示音前先回收
  if (audioGst && activeAudioId === null) stopAudio();
  else cancelAudioPrewarm();
  if (opusGaveUp) return;
  if (opusStartedOnce) {
    if (Date.now() < opusRestartAt) return;
    if (opusRestarts >= OPUS_RESTART_MAX) {
      opusGaveUp = true;
      console.log('[opus] restart limit, giving up');
      return;
    }
    opusRestarts++;
  }
  opusStartedOnce = true;
  const myGen = ++opusGen;
  opusPaused = false; opusPausedAt = 0;
  if (AEC_ACTIVE) {
    // AEC 模式: aec_helper 负责解码下行 + Speex 回声消除, stdout 帧流: 下行 PCM -> aplay, 残留 PCM -> mic 编码
    stopAecPlay();             // 清掉上一条 AEC 管道可能残留的 aplay, 防止抢占声卡
    aecOutBuf = Buffer.alloc(0);
    opusProc = spawn(AEC_HELPER, [AEC_FILTER_MS, AEC_FAR_DELAY, AEC_PLAY_GAIN], { env: opusEnv, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    opusProc.stdout.on('data', chunk => { aecOutBuf = Buffer.concat([aecOutBuf, chunk]); aecHandleOut(); });
    startAecPlay();
    console.log('[aec] helper started filter=' + AEC_FILTER_MS + 'ms far_delay=' + AEC_FAR_DELAY + 'f play_gain=' + AEC_PLAY_GAIN + '%');
  } else {
    // detached: 自成进程组, 回收时整组 kill 掉 decode/aplay
    opusProc = spawn('/bin/sh', ['-c', OPUS_DEC_CMD], { env: opusEnv, detached: true, stdio: ['pipe', 'inherit', 'pipe'] });
  }
  opusProc.on('error', e => console.log('[opus] spawn error', e.message));
  opusProc.on('exit', (c, s) => {
    console.log('[opus] exit', c, s);
    if (opusGen !== myGen) return;
    opusProc = null;
    opusPaused = false;
    stopAecPlay();
    if (shuttingDown) return;
    if (activeOpusId !== null && !opusGaveUp) {
      opusRestartAt = Date.now() + OPUS_RESTART_BACKOFF_MS;
      setTimeout(() => {
        if (!shuttingDown && opusGen === myGen && !opusProc && activeOpusId !== null) startOpus();
      }, OPUS_RESTART_BACKOFF_MS);
    }
  });
  opusProc.stdin.on('error', e => console.log('[opus] stdin', e.message));
  opusProc.stdin.on('drain', () => { if (opusGen === myGen) opusPaused = false; });
  opusProc.stderr.on('data', d => {
    const t = d.toString().trim();
    if (t) console.log('[opus] ' + t.slice(0, 200));
  });
  console.log('[opus] pipeline started for stream', activeOpusId);
}
function onOpusPacket(id, data) {
  opusRecv++;
  const s = opusStreams.get(id);
  if (!s || !s.supported) return;   // 迟到/未知流: 忽略
  // 音频焦点: 通话会话期间, 旧的/并存的媒体数据不得进扬声器
  s.packets++;
  s.lastPacketAt = Date.now();
  if (activeOpusId === null) {
    activeOpusId = id;
    opusRestarts = 0; opusGaveUp = false; opusStartedOnce = false;
    console.log('[opus] adopted stream', id, 'payloadType=' + s.payloadType, 'on first packet');
  } else if (id !== activeOpusId) {
    const cur = opusStreams.get(activeOpusId);
    const curStale = !cur || (Date.now() - cur.lastPacketAt) >= AUDIO_HOLD_MS;
    const prefer = s.payloadType === 100 && cur && cur.payloadType === 101;  // 通话优先于导航提示
    if (curStale || prefer) {
      activeOpusId = id;
      stopOpus();
      opusRestarts = 0; opusGaveUp = false; opusStartedOnce = false;
      console.log('[opus] switched active stream ->', id);
    } else {
      opusDropNS++;
      return;
    }
  }
  if (!opusProc) startOpus();
  if (!opusProc || !opusProc.stdin.writable) return;
  if (opusPaused) {
    const stuckFor = Date.now() - opusPausedAt;
    if (stuckFor > OPUS_DRAIN_MAX_MS) {
      console.log('[opus] drain timeout', stuckFor + 'ms, recycling pipeline');
      stopOpus();
      opusDropBP++;
      return;
    }
    opusDropBP++;
    return;
  }
  const b = toBuf(data);
  if (!b.length || b.length > 65535) return;
  opusFed++;
  if (s.packets === 1) console.log('[opus] first pkt stream', id, b.length, b.subarray(0, 16).toString('hex'));
  let ok = true;
  try {
    if (AEC_ACTIVE) {
      // 帧类型: 1=通话(type 100, 应用 play_gain); 3=其他 opus 流(导航 type 101, 原样不放大)
      const h = Buffer.alloc(5);
      h[0] = s.payloadType === 100 ? 1 : 3;
      h.writeUInt32BE(b.length, 1);
      ok = opusProc.stdin.write(Buffer.concat([h, b]));
    } else {
      const h = Buffer.alloc(4);
      h.writeUInt32BE(b.length, 0);
      ok = opusProc.stdin.write(Buffer.concat([h, b]));
    }
  } catch (e) { ok = false; }
  if (!ok) { opusPaused = true; opusPausedAt = Date.now(); }
}

// ---------- 麦克风上行 (mic-open -> parecord 4ch 48k -> 降混单声道 -> opus_helper encode -> {command:'mic'}) ----------
// ER6 的 audio_mgr 会按 PulseAudio source-output proplist 的 connection_id 放行/静音麦克风采集:
// 仅当 connection_id 是已注册的在用连接(实测取 natp VR 的 "VR:MIC-35")时才输出真实数据,
// 否则数据全 0。mic-open 时动态从现有未静音 source-output 读取, 读不到再回退默认值。
const PULSE_ENV = Object.assign({}, process.env, { PULSE_SERVER: process.env.PULSE_SERVER || 'unix:/run/pulse/native' });
const mics = new Map();   // id -> state
let micSeq = 0;
let defaultMicCid = 'VR:MIC-35';
function discoverMicCid(cb) {
  if (process.env.ER6_MIC_CID) { cb(process.env.ER6_MIC_CID); return; }
  const { exec } = require('node:child_process');
  exec('pactl list source-outputs', { env: PULSE_ENV, timeout: 5000 }, (err, out) => {
    let cid = null;
    if (!err && out) {
      for (const b of out.split('Source Output #')) {
        if (!/Mute: no/.test(b)) continue;
        const mm = b.match(/connection_id = "([^"]+)"/);
        if (mm) { cid = mm[1]; break; }
      }
    }
    if (cid) defaultMicCid = cid;
    cb(cid || defaultMicCid);
  });
}
// 4ch s16le 48k -> mono(rate) s16le; 返回 {out, rest} (rest 为不足一个输出步长的残余输入)
// ER6 实测: 4ch = card3 左右(ch0/ch1) + card2 左右(ch2/ch3), ch0/ch2 是有效麦克风,
// ch1/ch3 是低电平副麦。两路麦克风相位/延时不同, 直接平均会拖糊, 故只用主麦 ch0
// (ER6_MIC_CH 可改 0..3)。加一阶高通(去低频轰鸣/直流) + 帧级 AGC(自适应增益到目标电平,
// ER6_MIC_GAIN>0 时改用固定增益), 避免上一版固定 8 倍增益在说话轻/重时忽大忽小。
const MIC_CH = (parseInt(process.env.ER6_MIC_CH || '0', 10) || 0) & 3;
const MIC_FIXED_GAIN = Math.max(0, Math.min(64, parseInt(process.env.ER6_MIC_GAIN || '0', 10) || 0));
const MIC_HPF_A = 1 / (1 + 2 * Math.PI * 80 / 48000);   // ~80Hz 一阶高通(48k)
const AGC_TARGET_RMS = 3500, AGC_MIN_GAIN = 1, AGC_MAX_GAIN = 40;
function pcm48ToMono(buf, rate, st) {
  const step = rate === 48000 ? 1 : rate === 24000 ? 2 : 3;
  const unit = 8 * step;
  const outFrames = Math.floor(buf.length / unit);
  const out = Buffer.alloc(outFrames * 2);
  const chOff = MIC_CH * 2;
  let hx = st.hpfX, hy = st.hpfY;
  for (let f = 0; f < outFrames; f++) {
    let sum = 0;
    for (let k = 0; k < step; k++) {
      const x = buf.readInt16LE((f * step + k) * 8 + chOff);
      const y = MIC_HPF_A * (hy + x - hx);
      hx = x; hy = y;
      sum += y;
    }
    let v = Math.round(sum / step);
    if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
    out.writeInt16LE(v, f * 2);
  }
  st.hpfX = hx; st.hpfY = hy;
  return { out, rest: buf.subarray(outFrames * unit) };
}
// 帧级 AGC: 返回缩放后的 s16le 帧(新 Buffer); 更新 st.gain/st.rawPeak/st.peak
// AEC 模式下残余回声很小, 若仍按普通阈值(rms>30)+最大 40 倍增益, 会把残余回声/底噪放大
// 回可听电平并把增益剧烈抖动(听感卡顿)。AEC 用更温和的策略: 只在像语音时(rms>阈值)调整,
// 上限 12 倍; 安静帧把增益缓慢衰减到 1, 不放大残余。
const AEC_AGC_MAX_GAIN = 12, AEC_AGC_TARGET_RMS = 3000, AEC_AGC_SPEECH_RMS = 150;
function agcFrame(frame, st) {
  const n = frame.length >> 1;
  const out = Buffer.alloc(frame.length);
  if (MIC_FIXED_GAIN > 0) {
    for (let i = 0; i < n; i++) {
      let v = Math.round(frame.readInt16LE(i * 2) * MIC_FIXED_GAIN);
      if (v > 30000) v = 30000; else if (v < -30000) v = -30000;
      out.writeInt16LE(v, i * 2);
      const a = Math.abs(frame.readInt16LE(i * 2));
      if (a > st.rawPeak) st.rawPeak = a;
      if (Math.abs(v) > st.peak) st.peak = Math.abs(v);
    }
    return out;
  }
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const x = frame.readInt16LE(i * 2);
    const a = Math.abs(x);
    if (a > st.rawPeak) st.rawPeak = a;
    sumSq += x * x;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, n));
  if (AEC_ACTIVE) {
    if (rms > AEC_AGC_SPEECH_RMS) {
      let desired = AEC_AGC_TARGET_RMS / rms;
      if (desired < AGC_MIN_GAIN) desired = AGC_MIN_GAIN;
      if (desired > AEC_AGC_MAX_GAIN) desired = AEC_AGC_MAX_GAIN;
      st.gain += (desired - st.gain) * (desired < st.gain ? 0.25 : 0.05);
    } else {
      // 安静帧(纯残余回声/底噪): 增益缓慢回落到 1, 不放大
      st.gain += (1 - st.gain) * 0.15;
    }
    if (st.gain < AGC_MIN_GAIN) st.gain = AGC_MIN_GAIN;
    if (st.gain > AEC_AGC_MAX_GAIN) st.gain = AEC_AGC_MAX_GAIN;
  } else if (rms > 30) {   // 有语音: 朝目标电平调整
    let desired = AGC_TARGET_RMS / rms;
    if (desired < AGC_MIN_GAIN) desired = AGC_MIN_GAIN;
    if (desired > AGC_MAX_GAIN) desired = AGC_MAX_GAIN;
    // 增益上升慢(避免底噪放大), 下降快(防削波)
    st.gain += (desired - st.gain) * (desired < st.gain ? 0.35 : 0.08);
    if (st.gain < AGC_MIN_GAIN) st.gain = AGC_MIN_GAIN;
    if (st.gain > AGC_MAX_GAIN) st.gain = AGC_MAX_GAIN;
  }
  const g = st.gain;
  for (let i = 0; i < n; i++) {
    let v = Math.round(frame.readInt16LE(i * 2) * g);
    // 软限幅: 超过 24000 后压缩到 31000 以内
    const av = v < 0 ? -v : v;
    if (av > 24000) {
      const over = av - 24000;
      const lim = 24000 + Math.floor(7000 * over / (over + 7000));
      v = v < 0 ? -lim : lim;
    }
    out.writeInt16LE(v, i * 2);
    if (Math.abs(v) > st.peak) st.peak = Math.abs(v);
  }
  return out;
}
function micClose(id) {
  const st = mics.get(id);
  if (!st) return;
  st.closed = true;
  mics.delete(id);
  if (aecMicSt === st) aecMicSt = null;
  for (const p of [st.parec, st.enc]) {
    if (p && p.exitCode === null && p.signalCode === null) { try { p.kill('SIGKILL'); } catch (e) {} }
  }
  console.log('[mic] closed id=' + id + ' frames=' + st.frames + ' bytes=' + st.bytes + ' rawPeak=' + st.rawPeak + ' maxPeak=' + st.peak + ' gain=' + st.gain.toFixed(1));
}
function micCloseAll() { for (const id of [...mics.keys()]) micClose(id); }
// AEC 残留 PCM (48k 单声道) -> 目标采样率(24k/16k) + HPF, 返回 Mono PCM
function mono48ToRate(pcm48, rate, st) {
  const step = rate === 48000 ? 1 : rate === 24000 ? 2 : 3;
  const outFrames = Math.floor(pcm48.length / 2 / step);
  const out = Buffer.alloc(outFrames * 2);
  let hx = st.hpfX, hy = st.hpfY;
  for (let f = 0; f < outFrames; f++) {
    let sum = 0;
    for (let k = 0; k < step; k++) {
      const x = pcm48.readInt16LE((f * step + k) * 2);
      const y = MIC_HPF_A * (hy + x - hx);
      hx = x; hy = y;
      sum += y;
    }
    let v = Math.round(sum / step);
    if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
    out.writeInt16LE(v, f * 2);
  }
  st.hpfX = hx; st.hpfY = hy;
  return out;
}
// 把残留 PCM (48k mono, 任意块大小) 按目标 frameBytes 切帧 -> AGC -> 编码器
function feedEncPcm(st, pcm48) {
  if (st.closed || !st.enc || !st.enc.stdin.writable) return;
  const conv = mono48ToRate(pcm48, st.rate, st);
  let pcm = st.pcmRest.length ? Buffer.concat([st.pcmRest, conv]) : conv;
  while (pcm.length >= st.frameBytes) {
    const frameBuf = pcm.subarray(0, st.frameBytes);
    pcm = pcm.subarray(st.frameBytes);
    if (st.encPaused || st.encPending >= 8) continue;   // 编码队列积压: 丢帧保实时
    st.encPending++;
    const agcBuf = agcFrame(frameBuf, st);
    let okw = true;
    try { okw = st.enc.stdin.write(agcBuf); } catch (e) { okw = false; }
    if (!okw) st.encPaused = true;
  }
  st.pcmRest = Buffer.from(pcm);
}
function micOpen(id, opts) {
  micClose(id);
  const o = opts || {};
  if (o.codec !== 'opus') { console.log('[mic] unsupported codec', o.codec); return; }
  const rate = Number(o.sampleRate) || 48000;
  const frameMs = Number(o.frameMs) || 20;
  const bitrate = Number(o.bitrate) || 48000;
  if (rate !== 48000 && rate !== 24000 && rate !== 16000) { console.log('[mic] bad rate', rate); return; }
  const frameSamples = Math.round(rate * frameMs / 1000);
  const frameBytes = frameSamples * 2;
  if (frameSamples <= 0 || frameSamples > 9600) { console.log('[mic] bad frame', frameSamples); return; }
  const st = {
    id, gen: ++micSeq, opts: o, rate, frameMs, bitrate, frameSamples, frameBytes,
    parec: null, enc: null, closed: false, encPending: 0, encPaused: false,
    inRest: Buffer.alloc(0), pcmRest: Buffer.alloc(0), encOut: Buffer.alloc(0),
    aecRest: Buffer.alloc(0),
    frames: 0, bytes: 0, peak: 0, rawPeak: 0, gain: 4, hpfX: 0, hpfY: 0,
  };
  mics.set(id, st);
  if (AEC_ACTIVE) aecMicSt = st;
  console.log('[mic] open id=' + id + ' rate=' + rate + ' bitrate=' + bitrate + ' frameMs=' + frameMs + ' port=' + o.port + (AEC_ACTIVE ? ' aec=1' : ''));
  discoverMicCid(cid => {
    if (st.closed || mics.get(id) !== st) return;
    const mEnv = Object.assign({}, PULSE_ENV, { PULSE_PROP: 'connection_id=' + cid + ' application.name=carplay-mic' });
    let parec, enc;
    try {
      parec = spawn('parecord', ['--device=alsa_input.multicapture', '--format=s16le', '--rate=48000', '--channels=4', '--raw'],
        { env: mEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { console.log('[mic] parecord spawn error', e.message); if (mics.get(id) === st) { st.closed = true; mics.delete(id); } return; }
    st.parec = parec;
    try {
      enc = spawn(OPUS_HELPER, ['encode', String(rate), String(bitrate), String(frameMs)],
        { env: opusEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { console.log('[mic] encoder spawn error', e.message); micClose(id); return; }
    st.enc = enc;
    console.log('[mic] started parec pid=' + parec.pid + ' enc pid=' + enc.pid + ' cid=' + cid);
    parec.on('error', e => console.log('[mic] parec error', e.message));
    parec.stderr.on('data', d => { const t = d.toString().trim(); if (t) console.log('[mic] parec: ' + t.slice(0, 200)); });
    parec.stdout.on('data', chunk => {
      if (st.closed || mics.get(id) !== st || !enc.stdin.writable) return;
      // 输入重对齐到 4ch 帧(8 字节)
      let buf = st.inRest.length ? Buffer.concat([st.inRest, chunk]) : chunk;
      const step = rate === 48000 ? 1 : rate === 24000 ? 2 : 3;
      const unit = AEC_ACTIVE ? 8 : 8 * step;
      const useLen = Math.floor(buf.length / unit) * unit;
      st.inRest = buf.subarray(useLen);
      if (!useLen) return;
      if (AEC_ACTIVE) {
        // AEC 模式: 4ch 48k 取主麦 ch0 成 48k 单声道(不做 HPF/AGC, 保持线性), 按 20ms 帧送 aec_helper
        const frames = useLen / 8;
        const mono = Buffer.alloc(frames * 2);
        for (let f = 0; f < frames; f++) mono.writeInt16LE(buf.readInt16LE(f * 8), f * 2);
        let all = st.aecRest.length ? Buffer.concat([st.aecRest, mono]) : mono;
        while (all.length >= AEC_FRAME_BYTES) {
          const fr = all.subarray(0, AEC_FRAME_BYTES);
          all = all.subarray(AEC_FRAME_BYTES);
          if (opusProc && opusProc.stdin.writable) {
            const h = Buffer.alloc(5);
            h[0] = 2; h.writeUInt32BE(fr.length, 1);
            try { opusProc.stdin.write(Buffer.concat([h, fr])); } catch (e) {}
          }
        }
        st.aecRest = Buffer.from(all);
        return;
      }
      const { out } = pcm48ToMono(buf.subarray(0, useLen), rate, st);
      let pcm = st.pcmRest.length ? Buffer.concat([st.pcmRest, out]) : out;
      while (pcm.length >= frameBytes) {
        const frameBuf = pcm.subarray(0, frameBytes);
        pcm = pcm.subarray(frameBytes);
        if (st.encPaused || st.encPending >= 8) continue;   // 编码队列积压: 丢帧保实时
        st.encPending++;
        const agcBuf = agcFrame(frameBuf, st);
        let okw = true;
        try { okw = enc.stdin.write(agcBuf); } catch (e) { okw = false; }
        if (!okw) st.encPaused = true;
      }
      st.pcmRest = Buffer.from(pcm);
    });
    enc.stdin.on('error', e => console.log('[mic] enc stdin', e.message));
    enc.stdin.on('drain', () => { if (!st.closed) st.encPaused = false; });
    enc.stderr.on('data', d => { const t = d.toString().trim(); if (t) console.log('[mic] enc: ' + t.slice(0, 200)); });
    enc.stdout.on('data', chunk => {
      if (st.closed || mics.get(id) !== st) return;
      st.encOut = st.encOut.length ? Buffer.concat([st.encOut, chunk]) : Buffer.from(chunk);
      while (st.encOut.length >= 4) {
        const len = st.encOut.readUInt32BE(0);
        if (len === 0 || len > 65500) { console.log('[mic] bad encoded len', len); st.encOut = Buffer.alloc(0); break; }
        if (st.encOut.length < 4 + len) break;
        const pkt = Buffer.from(st.encOut.subarray(4, 4 + len));
        st.encOut = st.encOut.subarray(4 + len);
        if (st.encPending > 0) st.encPending--;
        st.frames++; st.bytes += pkt.length;
        try {
          if (child && child.connected !== false) {
            child.send({ command: 'mic', id, data: pkt, samples: st.frameSamples });
          }
        } catch (e) { console.log('[mic] send error', e.message); }
        if (st.frames === 1) console.log('[mic] first uplink pkt', len, 'samples=' + st.frameSamples, pkt.subarray(0, 12).toString('hex'));
        else if (st.frames % 250 === 0) console.log('[mic] uplink frames=' + st.frames + ' bytes=' + st.bytes + ' rawPeak=' + st.rawPeak + ' peak=' + st.peak + ' gain=' + st.gain.toFixed(1));
      }
    });
    parec.on('exit', (c, s) => {
      if (st.closed || mics.get(id) !== st) return;
      console.log('[mic] parecord exit', c, s);
      micClose(id);
    });
    enc.on('exit', (c, s) => {
      if (st.closed || mics.get(id) !== st) return;
      console.log('[mic] encoder exit', c, s);
      micClose(id);
    });
  });
}

// ---------- 触摸: ER6 event5(cyttsp4_mt) ----------
// 优先保留实测校准。普通手势未必覆盖边角，不将其坐标范围当作新校准。
const TOUCH_DEV = '/dev/input/event5';
let ABS_MAX_X = WIDTH - 1, ABS_MAX_Y = HEIGHT - 1;
// 触摸校准含 min 偏移(实测 X 64..753, Y 58..596), 归一化必须减 min 除范围。
// 声明必须在加载块之前(否则 TDZ 异常被 catch 吞掉, 校准静默失效)。
let CAL_MIN_X = 0, CAL_MIN_Y = 0;
try {
  const cal = JSON.parse(fs.readFileSync('/data/linuxplay/touch_cal.json', 'utf8'));
  // 完整验证范围后才应用(min<max, 数值有限)
  if (Number.isFinite(cal.minX) && Number.isFinite(cal.maxX) && cal.maxX > cal.minX &&
      Number.isFinite(cal.minY) && Number.isFinite(cal.maxY) && cal.maxY > cal.minY) {
    ABS_MAX_X = cal.maxX; ABS_MAX_Y = cal.maxY;
    CAL_MIN_X = cal.minX; CAL_MIN_Y = cal.minY;
    console.log('[touch] loaded cal: X ' + CAL_MIN_X + '..' + ABS_MAX_X + ' Y ' + CAL_MIN_Y + '..' + ABS_MAX_Y);
  } else { console.log('[touch] cal file invalid, using display dimensions'); }
} catch (e) { console.log('[touch] no cal file, using display dimensions'); }

let curX = 0, curY = 0, touching = false, lastSent = '';
function sendTouch() {
  if (shuttingDown) return;
  if (viewMode !== 'carplay') return;   // 原厂界面模式: 不把触摸转发给 iPhone
  if (btnTouch) return;                 // 悬浮按钮手势由宿主自己消费, 不发给 iPhone
  const x = Math.min(1, Math.max(0, (curX - CAL_MIN_X) / (ABS_MAX_X - CAL_MIN_X || 1)));
  const y = Math.min(1, Math.max(0, (curY - CAL_MIN_Y) / (ABS_MAX_Y - CAL_MIN_Y || 1)));
  const key = x.toFixed(4) + ',' + y.toFixed(4) + ',' + (touching ? 1 : 0);
  if (key === lastSent) return;
  lastSent = key;
  try { child.send({ command: 'touch', x, y, down: touching }); } catch (e) {}
}
// 悬浮按钮热区命中判断(触摸原始坐标经校换算为画面像素, 与 gdkpixbufoverlay 位置一致)
function touchInButton() {
  if (!overlayEnabled) return false;   // 悬浮层短暂重启期间仍识别按钮热区, 不丢点击
  const nx = (curX - CAL_MIN_X) / (ABS_MAX_X - CAL_MIN_X || 1);
  const ny = (curY - CAL_MIN_Y) / (ABS_MAX_Y - CAL_MIN_Y || 1);
  const px = nx * WIDTH, py = ny * HEIGHT;
  return px >= BTN_HOT.x && px <= BTN_HOT.x + BTN_HOT.w &&
         py >= BTN_HOT.y && py <= BTN_HOT.y + BTN_HOT.h;
}
// 触摸按下/松开状态切换: 落在按钮热区里按下→宿主吞掉整个手势, 原地松开时触发切换
function onTouchState(next) {
  if (next === touching) return;
  if (next) {                                   // down
    touching = true;
    // ABS_MT_TRACKING_ID 往往先于本帧 X/Y 到达; 不能用上一次触摸的旧坐标判断按钮,
    // 否则会出现点按钮没反应/在其他区域触碰却被当成按钮。
    touchDownPending = true;
  } else {                                      // up
    const wasBtn = btnTouch;
    const inHot = touchInButton();
    touching = false;
    if (wasBtn) {
      btnTouch = false;
      lastSent = '';
      if (inHot) { console.log('[btn] tapped -> toggle'); toggleView('touch-button'); }
      else console.log('[btn] released outside, cancel');
      suppressTouchSync = true;                 // 本轮 SYN 不再向 iPhone 发送任何触摸
    } else if (viewMode === 'factory' && overlayEnabled) {
      scheduleOverlayRaise();                   // 原厂触摸可能打开新 HMI 窗口, 松手后把悬浮按钮提回最上层
    }
  }
}
// Linux O_NONBLOCK: 车机 Node16 在普通阻塞 fd 上有 pending fs.read 时会卡住 process.exit
// (实测 exit 后进程不退出), 因此 event0/event5 都用非阻塞 fd + 50ms 轮询 readSync。
const O_NONBLOCK = (fs.constants && fs.constants.O_NONBLOCK) || 2048;
let touchFd = -1, touchPollTimer = null;
const evBuf = Buffer.alloc(16);
let touchSlot = 0, touchSyncLost = false, usesTrackingId = false;
let touchDirty = false;
function handleTouchEvent(type, code, value) {
  if (type === 0 && code === 3) { // SYN_DROPPED
    touchDownPending = false;
    if (btnTouch) { btnTouch = false; touching = false; suppressTouchSync = true; }
    else if (touching) { touching = false; sendTouch(); }
    touchSyncLost = true;
    return;
  }
  if (touchSyncLost) {
    if (type === 0 && code === 0) touchSyncLost = false;
    return;
  }
  if (type === 3 && code === 47) { touchSlot = value; return; } // ABS_MT_SLOT
  if (type === 3 && touchSlot === 0) {
    if (code === 53) curX = value;
    else if (code === 54) curY = value;
    else if (code === 57) { usesTrackingId = true; onTouchState(value >= 0); }
  } else if (type === 1 && code === 330 && !usesTrackingId) {
    onTouchState(value !== 0);
  } else if (type === 0 && code === 0) {
    if (touchDownPending) {
      touchDownPending = false;
      btnTouch = touchInButton();
      if (btnTouch) {
        suppressTouchSync = true;
        const px = Math.round((curX - CAL_MIN_X) / (ABS_MAX_X - CAL_MIN_X || 1) * WIDTH);
        const py = Math.round((curY - CAL_MIN_Y) / (ABS_MAX_Y - CAL_MIN_Y || 1) * HEIGHT);
        console.log('[btn] touch down in hotspot raw=' + curX + ',' + curY + ' px=' + px + ',' + py);
      }
    }
    if (suppressTouchSync) { suppressTouchSync = false; return; }
    touchDirty = true;
  }
}
function startTouch() {
  if (touchFd >= 0) return;
  try {
    touchFd = fs.openSync(TOUCH_DEV, ((fs.constants && fs.constants.O_RDONLY) || 0) | O_NONBLOCK);
    console.log('[touch] opened', TOUCH_DEV);
  } catch (e) { console.log('[touch] open failed', e.message); return; }
  // 5ms 轮询: 高频采样触摸屏, 避免 50ms 批量读造成滑动卡顿/不跟手;
  // 同一轮里连续多条坐标只发最后一条, 防止一堆相同时间戳的触摸事件挤爆 IPC。
  touchPollTimer = setInterval(() => {
    if (touchFd < 0 || shuttingDown) return;
    try {
      for (;;) {
        const n = fs.readSync(touchFd, evBuf, 0, 16, null);
        if (n !== 16) break;
        handleTouchEvent(evBuf.readUInt16LE(8), evBuf.readUInt16LE(10), evBuf.readInt32LE(12));
      }
    } catch (e) {
      if (!(e && (e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK'))) {
        console.log('[touch] device read stopped:', e ? e.message : 'error');
        if (touching) { touching = false; sendTouch(); }
        clearInterval(touchPollTimer); touchPollTimer = null;
        try { fs.closeSync(touchFd); } catch (e2) {}
        touchFd = -1;
      }
    }
    if (touchDirty) {
      touchDirty = false;
      if (touchFd >= 0) sendTouch();
    }
  }, 5);
}
console.log('[host] ER6-20261215-R3 screen =', WIDTH + 'x' + HEIGHT, 'secs =', SECS);

// ---------- 显示切换: 仅屏幕悬浮按钮 / 手机网页按钮(HOME/MENU 键不参与切换) ----------
// 切到原厂: 停视频管道(weston 露出原厂 UI), 帧照常 ACK 不阻塞 iPhone, 触摸不转发。
// 切回 CarPlay: 清队列重建视频管道, 向引擎请求关键帧快速恢复画面(多发几次防丢失)。
// 音频不受影响(原厂界面时音乐继续)。
const KEY_DEV = '/dev/input/event0';
let keyframeTimers = [];
let viewRecoveryTimers = [];
function sendKeyframeRequest() {
  try { child && child.send({ command: 'request-keyframe' }); } catch (e) {}
}
function clearKeyframeTimers() {
  for (const t of keyframeTimers) clearTimeout(t);
  keyframeTimers = [];
}
function clearViewRecoveryTimers() {
  for (const t of viewRecoveryTimers) clearTimeout(t);
  viewRecoveryTimers = [];
}
function forceRestartGst(reason) {
  if (shuttingDown || viewMode !== 'carplay') return;
  console.log('[gst] force restart (' + (reason || 'recovery') + ')');
  clearPaceTimer();
  try { if (gst && !gst.killed) gst.kill('SIGKILL'); } catch (e) {}
  gst = null; gstReady = false; paused = false; pausedAt = 0;
  gstFailures = 0; gstRestartAt = 0;
  cleanupWaylandShm('force restart');
  startGst();
}
function setView(target, why) {
  if (shuttingDown) return false;
  if (target !== 'carplay' && target !== 'factory') return false;
  if (viewMode === target) return false;
  if (overlayRaiseTimer) { clearTimeout(overlayRaiseTimer); overlayRaiseTimer = null; }
  if (target === 'factory') {
    viewMode = 'factory';
    viewFirstFramePending = false;
    console.log('[view] -> factory (CarPlay hidden) by ' + (why || '?') + ' t=' + new Date().toISOString());
    cancelAudioPrewarm();
    if (audioGst && activeAudioId === null) stopAudio();   // 回收空闲预启动管道, 让原厂声源可用
    clearKeyframeTimers();
    clearViewRecoveryTimers();
    if (touching) { touching = false; }
    btnTouch = false; suppressTouchSync = false;
    lastSent = '';
    if (gst) { try { gst.kill('SIGKILL'); } catch (e) {} gst = null; gstReady = false; paused = false; pausedAt = 0; headerPending = false; }
    cleanupWaylandShm('factory');
    vq.length = 0; vqBytes = 0;
    startOverlayProc(0);   // 原厂界面也保留悬浮按钮, 点它切回 CarPlay
  } else {
    viewMode = 'carplay';
    viewSwitchAt = Date.now();
    viewFirstFramePending = true;
    console.log('[view] -> carplay by ' + (why || '?') + ' t=' + new Date().toISOString());
    gstFailures = 0;
    gstRestartAt = 0;
    headerPending = true;
    // 切回 CarPlay 时一律重建干净的视频管道, 不继承之前的 paused/背压/卡死状态
    if (gst) { try { gst.kill('SIGKILL'); } catch (e) {} gst = null; gstReady = false; }
    paused = false; pausedAt = 0;
    lastOutSeen = framesOut; lastOutChangeAt = Date.now(); stallRestarts = 0;
    ensureGst();
    // 管道就绪后由 400ms 定时器 pump; 关键帧请求在切换瞬间和之后各补几次
    clearKeyframeTimers();
    for (const ms of [0, 350, 900, 2000]) {
      keyframeTimers.push(setTimeout(() => {
        if (!shuttingDown && viewMode === 'carplay') sendKeyframeRequest();
      }, ms));
    }
    // 切回后如果 2.5s / 6s 仍无任何帧写出, 主动重建管道并重新要关键帧(最多两次)
    clearViewRecoveryTimers();
    const outAtSwitch = framesOut;
    for (const ms of [2500, 6000]) {
      viewRecoveryTimers.push(setTimeout(() => {
        if (shuttingDown || viewMode !== 'carplay') return;
        if (framesOut > outAtSwitch) return;
        console.log('[view] carplay still has no frame after ' + ms + 'ms, force restart pipeline');
        forceRestartGst('carplay stalled ' + ms + 'ms');
        sendKeyframeRequest();
      }, ms));
    }
    scheduleAudioPrewarm('view-carplay', 700);
  }
  return true;
}
let lastToggleAt = 0;
const TOGGLE_COOLDOWN_MS = 1500;
function toggleView(why) {
  const now = Date.now();
  // 切回 CarPlay 后画面/管线需要约 0.5~1s 才出来; 期间重复点击不能把状态又切回原厂,
  // 否则用户看到的就是“点按钮没反应”(实际被第二次点击抵消了)。
  if (now - lastToggleAt < TOGGLE_COOLDOWN_MS) {
    console.log('[btn] toggle ignored (cooldown ' + (now - lastToggleAt) + 'ms)');
    return false;
  }
  lastToggleAt = now;
  return setView(viewMode === 'carplay' ? 'factory' : 'carplay', why || 'key');
}
// 方向盘切歌键(event0 实测 key code): 402=上一首, 403=下一首; 164=播放/暂停(预留)。
// CarPlay: 发 IPC media 命令给引擎 -> Media HID(Consumer Page) Scan Previous/Next Track。
// 引擎 run.js: media index 1=Play 2=Pause 3=Play/Pause 4=Scan Next 5=Scan Previous
const KEY_PREV = 402;
const KEY_NEXT = 403;
const KEY_PLAYPAUSE = 164;
function sendMediaIndex(index) {
  try { child && child.send({ command: 'media', index }); console.log('[media] key ->', index); } catch (e) {}
}
// 实体电话键(event0 实测): code=169 (KEY_PHONE)。CarPlay Telephony HID:
// 引擎 run.js telephony index 1=Hook Switch(接听/挂断切换) 2=Flash 3=Drop 4=Mute。
const KEY_PHONE = 169;
function sendTelephonyIndex(index) {
  try { child && child.send({ command: 'telephony', index }); console.log('[telephony] key ->', index); } catch (e) {}
}
function handleKeyEvent(type, code, value) {
  if (type !== 1) return;
  if (code === KEY_PREV || code === KEY_NEXT || code === KEY_PLAYPAUSE) {
    if (value === 1) {   // 忽略 repeat(value=2)/松开
      if (code === KEY_PREV) sendMediaIndex(5);
      else if (code === KEY_NEXT) sendMediaIndex(4);
      else sendMediaIndex(3);
    }
    return;
  }
  if (code === KEY_PHONE) {
    if (value === 1) {
      // 通话中(有 type100 电话音频流): Drop(3) 挂断; 空闲/来电: Hook Switch(1) 接听/切换。
      const idx = callActive ? 3 : 1;
      sendTelephonyIndex(idx);
    }
    return;
  }
}
let keyPollTimer = null;
function startKey() {
  try {
    keyFd = fs.openSync(KEY_DEV, ((fs.constants && fs.constants.O_RDONLY) || 0) | O_NONBLOCK);
    console.log('[key] opened', KEY_DEV);
  } catch (e) { console.log('[key] open failed', e.message); return; }
  const kb = Buffer.alloc(16);
  keyPollTimer = setInterval(() => {
    if (keyFd < 0 || shuttingDown) return;
    try {
      for (;;) {
        const n = fs.readSync(keyFd, kb, 0, 16, null);
        if (n !== 16) break;
        handleKeyEvent(kb.readUInt16LE(8), kb.readUInt16LE(10), kb.readInt32LE(12));
      }
    } catch (e) {
      if (e && (e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK')) return;
      console.log('[key] device read stopped:', e ? e.message : 'error');
      clearInterval(keyPollTimer); keyPollTimer = null;
      try { fs.closeSync(keyFd); } catch (e2) {}
      keyFd = -1;
    }
  }, 50);
}
startKey();

// ---------- 车机音量键/静音键同步 ----------
// CarPlay 音乐经 alsasink device=default(card0 IIS0) 直出, 绕开 audio_mgr; 车机方向盘音量键/
// 静音键只更新 AudioManager 的 Media 音量/静音状态, 不会写 card0 ASP mixer。am-keysync.sh 把
// AudioManager 状态轮询映射到 Asp Primary-VolumeDb/Primary-Mute(并保持 Route=IIS0)。
let keysyncProc = null;
function startKeysync() {
  if (process.env.ER6_NO_KEYSYNC === '1') return;
  try {
    keysyncProc = spawn('/bin/sh', ['/data/linuxplay/am-keysync.sh', String(process.pid)], { env, stdio: ['ignore', 'inherit', 'inherit'] });
    keysyncProc.on('error', e => console.log('[keysync] spawn error', e.message));
    keysyncProc.on('exit', (c, s) => { console.log('[keysync] exit', c, s); keysyncProc = null; });
    console.log('[keysync] started pid=' + keysyncProc.pid);
  } catch (e) { console.log('[keysync] start failed', e.message); }
}

// ---------- 手机/电脑网页遥控按钮 (固定地址 http://192.168.251.1:8090) ----------
// 车机热点每次开机网段随机(192.168.x.1), 这里在热点接口上额外挂固定别名 IP,
// iPhone 连上 CarPlay 热点后在 Safari 打开固定地址即可点大按钮在 CarPlay/原厂车机间切换。
// 也可用「快捷指令」的"获取 URL 内容" GET /toggle 做成 Siri 语音开关。
const http = require('node:http');
const WEB_PORT = parseInt(process.env.ER6_WEB_PORT || '8090', 10);
const WEB_ALIAS = '192.168.251.1';
let webServer = null, webAliasLoggedIf = '';
function ensureNetAlias() {
  try {
    let iface = NET_IF;
    if (!iface || !fs.existsSync('/sys/class/net/' + iface)) {
      const cand = fs.readdirSync('/sys/class/net').filter(n => /^p2p-wlan0-/.test(n)).sort()[0];
      if (!cand) return;
      iface = cand;
    }
    let has = false;
    try {
      has = execFileSync('/sbin/ip', ['-4', 'addr', 'show', 'dev', iface], { encoding: 'utf8' }).indexOf(WEB_ALIAS) >= 0;
    } catch (e) {}
    if (!has) {
      execFileSync('/sbin/ip', ['addr', 'add', WEB_ALIAS + '/24', 'dev', iface], { stdio: 'ignore' });
      console.log('[web] alias ' + WEB_ALIAS + '/24 added on ' + iface);
    } else if (webAliasLoggedIf !== iface) {
      console.log('[web] alias ' + WEB_ALIAS + '/24 already on ' + iface);
    }
    webAliasLoggedIf = iface;
  } catch (e) { console.log('[web] alias failed: ' + e.message); }
}
const WEB_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>车机 · CarPlay 切换</title>
<style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;min-height:100vh;padding:18px 0 32px;display:flex;flex-direction:column;align-items:center;gap:16px;background:#101216;color:#fff;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
.card{width:min(92vw,420px);padding:24px 22px;border-radius:24px;background:#1c2028;box-shadow:0 12px 40px rgba(0,0,0,.45);text-align:center}
.h{font-size:15px;letter-spacing:2px;color:#8b93a3;margin-bottom:12px}
.st{font-size:26px;font-weight:700;margin-bottom:20px}
.sw{width:100%;padding:20px 16px;border:0;border-radius:18px;font-size:22px;font-weight:700;color:#fff;background:#2f7df6;transition:transform .08s,opacity .2s}
.sw:active{transform:scale(.97)}
.sw:disabled{opacity:.5}
body[data-m="f"] .sw{background:#2fb364}
.tip{margin-top:16px;font-size:13px;line-height:1.6;color:#7d8595}
.eqtitle{font-size:17px;font-weight:700;margin-bottom:14px;letter-spacing:1px}
.presets{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:16px}
.presets button{padding:11px 4px;border:0;border-radius:12px;background:#2a303c;color:#d9dfeb;font-size:15px;font-weight:600}
.presets button.on{background:#2f7df6;color:#fff}
.band{display:flex;align-items:center;gap:8px;margin:7px 0}
.band .fq{width:52px;text-align:right;font-size:13px;color:#8b93a3;flex:none}
.band .db{width:48px;text-align:left;font-size:12px;color:#b6bfd0;flex:none}
.band input[type=range]{flex:1;min-width:0;accent-color:#2f7df6}
.apply{display:flex;gap:8px;margin-top:16px}
.apply button{flex:1;padding:13px 8px;border:0;border-radius:13px;font-size:15px;font-weight:700}
.apply .save{background:#2f7df6;color:#fff}
.apply .save:disabled{opacity:.45}
.apply .reset{background:#2a303c;color:#d9dfeb}
.eqmsg{margin-top:10px;min-height:18px;font-size:12px;color:#7d8595}
</style></head>
<body data-m="c"><div class="card">
<div class="h">车机屏幕切换</div>
<div id="st" class="st">读取中…</div>
<button id="b" class="sw" onclick="go()">请稍候</button>
<div class="tip">${WEB_ALIAS}:${WEB_PORT} · 车机热点下打开<br>点一下在 CarPlay 与原生车机间切换</div>
</div>
<div class="card">
<div class="eqtitle">CarPlay 音频均衡器</div>
<div id="presets" class="presets"></div>
<div id="bands"></div>
<div class="apply"><button class="reset" onclick="applyPreset('flat')">恢复原声</button><button id="save" class="save" onclick="applyCustom()" disabled>应用自定义</button></div>
<div id="eqmsg" class="eqmsg">拖动滑块后点「应用自定义」</div>
</div>
<script>
var EQ_LABELS=['29','59','119','237','474','947','1.9k','3.8k','7.5k','15k'];
var eqState=null,dirty=false,saving=false;
function paint(j){var c=j.mode==='carplay';document.getElementById('st').textContent=c?'当前：CarPlay 画面':'当前：原生车机';document.getElementById('b').textContent=c?'切到原生车机':'打开 CarPlay';document.body.dataset.m=c?'c':'f';}
function refresh(){fetch('/state',{cache:'no-store'}).then(function(r){return r.json()}).then(paint).catch(function(){});}
function go(){var b=document.getElementById('b');b.disabled=true;fetch('/toggle',{method:'POST',cache:'no-store'}).then(function(r){return r.json()}).then(function(j){paint(j);}).catch(function(){}).then(function(){setTimeout(function(){refresh();b.disabled=false;},700);});}
function setMsg(t){document.getElementById('eqmsg').textContent=t;}
function updateVals(){for(var i=0;i<10;i++){var v=Number(document.getElementById('eqb'+i).value);document.getElementById('eqd'+i).textContent=(v>0?'+':'')+v.toFixed(1)+'dB';}}
function buildEqUI(j){
  eqState=j;
  var ps=document.getElementById('presets');ps.innerHTML='';
  (j.presets||[]).forEach(function(p){
    var b=document.createElement('button');b.textContent=p.name;b.dataset.key=p.key;
    if(j.preset===p.key)b.className='on';
    b.onclick=function(){applyPreset(p.key);};
    ps.appendChild(b);
  });
  var box=document.getElementById('bands');
  if(!box.dataset.built){
    box.dataset.built='1';
    for(var i=0;i<10;i++){
      var row=document.createElement('div');row.className='band';
      var fq=document.createElement('span');fq.className='fq';fq.textContent=EQ_LABELS[i]+'Hz';
      var r=document.createElement('input');r.type='range';r.min='-12';r.max='12';r.step='0.5';r.id='eqb'+i;
      r.oninput=function(){dirty=true;document.getElementById('save').disabled=false;updateVals();};
      var db=document.createElement('span');db.className='db';db.id='eqd'+i;
      row.appendChild(fq);row.appendChild(r);row.appendChild(db);box.appendChild(row);
    }
  }
  for(var k=0;k<10;k++)document.getElementById('eqb'+k).value=j.bands[k];
  dirty=false;document.getElementById('save').disabled=true;updateVals();
}
function loadEq(){fetch('/eq',{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){if(j&&j.ok)buildEqUI(j);}).catch(function(){setMsg('均衡器读取失败');});}
function applyPreset(key){
  if(saving)return;saving=true;setMsg('正在应用…');
  fetch('/eq?preset='+encodeURIComponent(key),{method:'POST',cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
    if(j&&j.ok){
      buildEqUI(j);
      var nm=j.preset;(j.presets||[]).forEach(function(p){if(p.key===j.preset)nm=p.name;});
      setMsg('已应用：'+nm);
    }else setMsg('应用失败');
  }).catch(function(){setMsg('应用失败');}).then(function(){saving=false;});
}
function applyCustom(){
  if(saving)return;saving=true;setMsg('正在应用自定义…');
  var a=[];for(var i=0;i<10;i++)a.push(document.getElementById('eqb'+i).value);
  fetch('/eq?bands='+encodeURIComponent(a.join(',')),{method:'POST',cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
    if(j&&j.ok){buildEqUI(j);setMsg('已应用自定义均衡器');}else setMsg('应用失败');
  }).catch(function(){setMsg('应用失败');}).then(function(){saving=false;});
}
setInterval(refresh,2000);refresh();loadEq();
</script></body></html>`;
function startWeb() {
  ensureNetAlias();
  setInterval(ensureNetAlias, 15000).unref();
  webServer = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    res.setHeader('Cache-Control', 'no-store');
    if (u === '/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ mode: viewMode, connected: !!connected, audioDelayMs, eqPreset, eqBands, eqAvailable: eqPluginAvailable() }));
      return;
    }
    if (u === '/audio-delay') {
      const m = /[?&]ms=(\d+)/.exec(req.url || '');
      if (m) {
        const ms = parseInt(m[1], 10);
        if (Number.isFinite(ms) && ms >= 0 && ms <= AUDIO_DELAY_MAX_MS) setAudioDelay(ms, 'web');
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, delayMs: audioDelayMs }));
      return;
    }
    if (u === '/eq') {
      const qs = (req.url || '').split('?')[1] || '';
      const params = {};
      qs.split('&').forEach(kv => {
        const i = kv.indexOf('=');
        if (i > 0) { try { params[decodeURIComponent(kv.slice(0, i))] = decodeURIComponent(kv.slice(i + 1)); } catch (e) {} }
      });
      if (req.method === 'POST' || params.preset || params.bands) {
        let ok = false, why = 'bad request';
        if (params.preset) {
          ok = applyEq(params.preset, null, 'web');
          if (!ok) why = 'bad preset';
        } else if (params.bands) {
          const arr = params.bands.split(',').map(Number);
          if (arr.length === 10 && arr.every(Number.isFinite)) { ok = applyEq('custom', arr, 'web'); why = 'bad bands'; }
          else why = 'bad bands';
        }
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(ok ? Object.assign({ ok: true }, eqState()) : { ok: false, error: why }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(Object.assign({ ok: true }, eqState())));
      return;
    }
    if (u === '/toggle' || u === '/carplay' || u === '/factory') {
      const target = u === '/toggle' ? (viewMode === 'carplay' ? 'factory' : 'carplay') : u.slice(1);
      const changed = setView(target, 'web');
      console.log('[web] ' + req.method + ' ' + u + ' -> ' + viewMode + (changed ? '' : ' (unchanged)'));
      if (req.method === 'POST' || String(req.headers.accept || '').indexOf('application/json') >= 0) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, changed, mode: viewMode }));
      } else {
        res.writeHead(302, { Location: '/' });
        res.end();
      }
      return;
    }
    if (u === '/' || u === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(WEB_HTML);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  webServer.on('error', e => console.log('[web] server error: ' + e.message));
  webServer.listen(WEB_PORT, '0.0.0.0', () => {
    console.log('[web] control page http://' + WEB_ALIAS + ':' + WEB_PORT + '/');
  });
}

let connected = false;
// 优雅退出: 先请引擎 IPC stop(引擎 shutdown 自己收尾蓝牙子进程/媒体/UDP),
// 限时等待其自行退出; 仅对超时的存活子进程兜底 SIGKILL。
// 总退出预算 < 监督脚本 TERM→KILL 的 1s 窗口(见 hotspot-full-er6.sh restore)。
const HOST_STOP_WAIT_MS = 700;
let stopRequested = false;
function procAlive(p) { return !!(p && p.exitCode === null && p.signalCode === null); }
function killAllRecorded() {
  // 只回收本宿主记录的子进程, 不留孤儿占端口
  micCloseAll();
  for (const proc of [child, gst, audioGst, keysyncProc, btnProc]) {
    if (procAlive(proc)) { try { proc.kill('SIGKILL'); } catch (e) {} }
  }
  if (procAlive(opusProc)) killOpusProc(opusProc);
  stopAecPlay();
}
function stopHost(code) {
  if (stopRequested) return;          // 幂等: child exit 回调在等待期触发时交给轮询收尾
  stopRequested = true;
  shuttingDown = true;                // 停止日常处理, 禁止一切重启路径
  micCloseAll();
  stopOpus();
  if (unmuteTimer) { clearInterval(unmuteTimer); unmuteTimer = null; }
  if (watchdogTimer) clearInterval(watchdogTimer);
  if (statTimer) { clearInterval(statTimer); statTimer = null; }
  clearPaceTimer();
  if (overlayRaiseTimer) { clearTimeout(overlayRaiseTimer); overlayRaiseTimer = null; }
  if (firstFrameTimer) clearTimeout(firstFrameTimer);
  if (lifeTimer) clearTimeout(lifeTimer);
    clearKeyframeTimers();
  clearViewRecoveryTimers();
  stopOverlayProc('host stop');
  if (webServer) { try { webServer.close(); } catch (e) {} webServer = null; }
  if (keyPollTimer) { clearInterval(keyPollTimer); keyPollTimer = null; }
  if (touchPollTimer) { clearInterval(touchPollTimer); touchPollTimer = null; }
  try { if (keyFd >= 0) { fs.closeSync(keyFd); keyFd = -1; } } catch (e) {}
  try { if (touchFd >= 0) { fs.closeSync(touchFd); touchFd = -1; } } catch (e) {}
  const engineAlive = procAlive(child);
  if (engineAlive) {
    try { child.send({ command: 'stop' }); } catch (e) { console.log('[stop] ipc stop failed', e.message); }
    const t0 = Date.now();
    const poll = setInterval(() => {
      if (!procAlive(child) || Date.now() - t0 >= HOST_STOP_WAIT_MS) {
        clearInterval(poll);
        const forced = procAlive(child);
        if (forced) console.log('[stop] engine did not exit in', HOST_STOP_WAIT_MS + 'ms, force killing');
        killAllRecorded();
        process.exit(forced ? code || 1 : code);
      }
    }, 50);
    return;
  }
  // 引擎已不在(如 exit 回调进来): 直接兜底清理其余子进程
  killAllRecorded();
  process.exit(code);
}
process.on('SIGTERM', () => stopHost(1));
process.on('SIGINT', () => stopHost(1));
const FIRST_FRAME_WAIT = parseInt(process.env.ER6_FIRST_FRAME_WAIT || '90', 10) * 1000;
firstFrameTimer = setTimeout(() => {
  if (!connected) { console.error('[host] no video within ' + (FIRST_FRAME_WAIT/1000) + 's'); stopHost(1); }
}, FIRST_FRAME_WAIT);

child = fork('/data/carplay/app/build/engine/run.js', [], {
  execPath: '/data/carplay/node.sh',
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  serialization: 'advanced',
});
child.on('message', m => {
  if (shuttingDown || !m || typeof m !== 'object') return;
  // CarPlay 的「汽车」入口: 只切回原厂画面, 保持 CarPlay 会话和悬浮切换按钮, 随时可点按钮回来。
  if (daily && m.type === 'show-settings') { setView('factory', 'ios-car-settings'); return; }
  if (m.type === 'video-config') { onConfig(m.data, m.generation); return; }
  if (m.type === 'video-frame') { onFrame(m.data, m.frameId, m.generation); return; }
  if (m.type === 'audio-config') {
    const supported = isSupportedMedia(m.opts);
    const opusSup = isSupportedOpus(m.opts);
    const prev = audioStreams.get(m.id);   // 乱序兼容: active 事件先于 config 时保留状态
    if (!supported) audioStreams.delete(m.id);   // 非媒体流(opus 等)不占媒体流表
    else audioStreams.set(m.id, {
      supported,
      // null=引擎尚未表态(可凭首包隐式入选); true/false=显式指令
      active: prev ? prev.active : null,
      activatedAt: prev ? prev.activatedAt : 0,
      packets: prev ? prev.packets : 0,
      lastPacketAt: prev ? prev.lastPacketAt : 0,
    });
    if (opusSup) {
      const po = opusStreams.get(m.id);
      opusStreams.set(m.id, {
        supported: true,
        payloadType: m.opts.payloadType,
        active: po ? po.active : null,
        activatedAt: po ? po.activatedAt : 0,
        packets: po ? po.packets : 0,
        lastPacketAt: po ? po.lastPacketAt : 0,
      });
      console.log('[opus] stream', m.id, 'supported:', JSON.stringify(m.opts));
      if (m.opts.payloadType === 100) onCallStart();
    } else if (!supported) {
      console.log('[audio] stream', m.id, 'unsupported:', JSON.stringify(m.opts));
    }
    selectActiveAudio();
    console.log('[MSG]', JSON.stringify(m).slice(0, 200));
    return;
  }
  if (m.type === 'audio-active') {
    let s = audioStreams.get(m.id);
    if (!s) { s = { supported: false, active: null, activatedAt: 0, packets: 0, lastPacketAt: 0 }; audioStreams.set(m.id, s); }
    s.active = !!m.active;
    // 激活时刻: 单调递增序号保证"后激活者胜", 同一毫秒到达也不会并列
    if (s.active) { audioSelectSeq++; s.activatedAt = audioSelectSeq; }
    selectActiveAudio();
    if (opusStreams.has(m.id)) {
      const o = opusStreams.get(m.id);
      o.active = !!m.active;
      if (!m.active && activeOpusId === m.id) {
        activeOpusId = null;
        stopOpus();
        console.log('[opus] deactivated stream', m.id);
      }
    }
    return;
  }
  if (m.type === 'audio-close') {
    const wasOpus = opusStreams.get(m.id);
    audioStreams.delete(m.id);
    opusStreams.delete(m.id);
    if (wasOpus) {
      if (activeOpusId === m.id) { activeOpusId = null; stopOpus(); }
      console.log('[opus] closed stream', m.id);
      if (wasOpus.payloadType === 100) onCallEndIfNoCallStreams();
    }
    selectActiveAudio();   // 关闭后: 恢复仍活跃的其他流, 无候选则停管道
    return;
  }
  if (m.type === 'audio') {
    const os = opusStreams.get(m.id);
    if (os) { onOpusPacket(m.id, m.data); return; }
    if (callActive && audioStreams.has(m.id)) { audioRecv++; audioDropCall++; return; }
    onAudio(m.id, m.data);
    return;
  }
  if (m.type === 'mic-open') { micOpen(m.id, m.opts); return; }
  if (m.type === 'mic-close') { micClose(m.id); return; }
  if (m.type === 'video-diagnostic') return;
  console.log('[MSG]', JSON.stringify(m).slice(0, 300));
});
child.on('error', e => console.log('[ERR]', e.message));
child.on('exit', (c, s) => {
  console.log('[EXIT]', c, s);
  if (daily && connected && viewMode !== 'factory') {
    stopHost(75); // 仅已出过帧的会话允许外层重新连接一次
  } else {
    stopHost(connected && c === 0 ? 0 : 1);
  }
});
child.send({
  command: 'start',
  settings: {
    fps: FPS, width: WIDTH, height: HEIGHT,
    wirelessMode: WIRELESS_MODE, networkInterface: NET_IF,
    targetBluetooth: MAC,
    ssid: SSID, password: PASSWORD, channel: CHANNEL,
    mediaVolume: 1, callVolume: 1,
  },
});
console.log('[btn] overlay ' + (overlayEnabled ? 'on mode=' + (useNativeOverlay ? 'native-wayland' : 'gst') + ' hot=' + JSON.stringify(BTN_HOT) : 'off (raw/bin missing)'));
startWeb();
startKeysync();
startTouch();                         // 启动即监听触摸, 不等 CarPlay 首帧
try { if (overlayEnabled) startOverlayProc(0); } catch (e) {}
statTimer = setInterval(() => {
  // 悬浮按钮层保活: 主画面正常但悬浮进程意外退出时重启
  if (overlayEnabled && !btnAlive() && !btnTimer && (viewMode === 'factory' || gstAlive())) startOverlayProc(0);
  const now = Date.now(), dt = (now - lastStat) / 1000 || 1;
  const df = framesIn - lastFrames, db = vbytes - lastBytes;
  lastStat = now; lastFrames = framesIn; lastBytes = vbytes;
  console.log('[stat] in=' + framesIn + ' out=' + framesOut + ' drop=' + dropped + ' paused=' + paused + ' cfg=' + configured
    + ' | fps=' + (df / dt).toFixed(1) + ' vid=' + (db / 1024 / dt).toFixed(0) + 'KB/s'
    + (FRAME_PACE ? ' | pace=' + paceInterval.toFixed(1) + 'ms qv=' + vq.length : '')
    + ' | aud recv=' + audioRecv + ' fed=' + audioFed + ' dropNS=' + audioDropNotSelected
    + ' dropUS=' + audioDropUnsupported + ' dropNP=' + audioDropNoPipeline
    + ' dropBP=' + audioDropBackpressure + ' dropDelay=' + audioDropDelay + ' paused=' + audioPaused + ' q=' + audioDelayQ.length + ' ' + audioBytes + 'B'
    + ' active=' + activeAudioId
    + ' | call=' + (callActive ? 1 : 0) + '/' + (activeOpusId !== null ? activeOpusId : '-')
    + ' opus recv=' + opusRecv + ' fed=' + opusFed + ' dropNS=' + opusDropNS + ' dropBP=' + opusDropBP
    + ' mic=' + [...mics.keys()].join(',') + ' dropCall=' + audioDropCall);
}, 5000);
if (SECS !== 0) {
  lifeTimer = setTimeout(() => {
    console.log('[host] timeout, stopping');
    stopHost(connected ? 0 : 1);
  }, SECS * 1000);
}
