// index.js — 荣威 eRX5 (ti_ip31) 原生 yunos/ui/view 静态 Liquid Glass CarPlay 控制中心 (v3)
// 说明：
//   - 100% 原生 yunos/ui/view 渲染，零 WebView、零动画、满屏 960x1104 无白边
//   - 修复：关闭 fast-render-mode 并每次渲染/切页主动 invalidate()+window.update() 确保实时刷新
//   - 修复：全部半透明色统一使用 rgba(...)，右侧状态胶囊升级为 Liquid Glass 透明切图
//   - 修复：切页同时移动离屏 left=2000 + visibility=None + 300ms 防误触锁，彻底避免隐藏页抢点
//   - 动态参数全部实时从 http://127.0.0.1:17082/api/state 读取（零硬编码）
'use strict';

global.appUsingJsLayout = false;
process.env.AGILNGMODE = 'ng';
global.appUsingFastRender = false;
process.env.CAFUI2 = true;

const fs = require('fs');
const http = require('http');
const Application = require('lego/framework/app/Application');
const View = require('yunos/ui/view/View');
const CompositeView = require('yunos/ui/view/CompositeView');
const TextView = require('yunos/ui/view/TextView');
const ImageView = require('yunos/ui/view/ImageView');

const VIS_VISIBLE = View.Visibility.Visible;
const VIS_NONE = View.Visibility.None;

const RES_DIR = 'file://' + __dirname + '/cp-ui-res/';
const HOST_PORT = 17081;
const CTL_PORT = 17082;
const LOG_PATH = '/tmp/ktv-ui.log';

function ulog(msg) {
  try { fs.appendFileSync(LOG_PATH, new Date().toISOString() + ' ' + msg + '\n'); } catch (e) {}
}

function httpGetJson(port, path, cb, timeoutMs) {
  try {
    const req = http.request({
      host: '127.0.0.1',
      port: port,
      path: path,
      method: 'GET',
      timeout: timeoutMs || 1500,
    }, function (res) {
      let body = '';
      res.on('data', function (d) { body += d; });
      res.on('end', function () {
        try { cb(null, JSON.parse(body)); } catch (e) { cb(e); }
      });
    });
    req.on('error', function (e) { cb(e); });
    req.on('timeout', function () { try { req.destroy(); } catch (e) {} cb(new Error('timeout')); });
    req.end();
  } catch (e) {
    cb(e);
  }
}

function addBox(parent, x, y, w, h, radius, bgColor, borderColor, borderWidth) {
  const v = new View();
  v.left = x;
  v.top = y;
  v.width = w;
  v.height = h;
  if (radius) v.borderRadius = radius;
  v.background = bgColor || 'transparent';
  if (borderWidth && borderColor) {
    v.borderWidth = borderWidth;
    v.borderColor = borderColor;
  }
  parent.addChild(v);
  return v;
}

function addContainer(parent, x, y, w, h) {
  const c = new CompositeView();
  c.left = x;
  c.top = y;
  c.width = w;
  c.height = h;
  c.background = 'transparent';
  parent.addChild(c);
  return c;
}

function addImg(parent, file, x, y, w, h) {
  const iv = new ImageView();
  iv.left = x;
  iv.top = y;
  iv.width = w;
  iv.height = h;
  iv.scaleType = ImageView.ScaleType.Fitxy;
  iv.src = RES_DIR + file;
  parent.addChild(iv);
  return iv;
}

function addText(parent, text, x, y, w, h, size, color, weight, align) {
  const t = new TextView();
  t.left = x;
  t.top = y;
  t.width = w;
  t.height = h;
  t.text = text ? String(text) : '';
  t.fontSize = size || 22;
  t.color = color || '#F7F9FC';
  t.fontWeight = weight || TextView.FontWeight.Normal;
  t.align = (align !== undefined) ? align : TextView.Align.Left;
  t.verticalAlign = TextView.VerticalAlign.Middle;
  t.multiLine = false;
  t.elideMode = TextView.ElideMode.ElideRight;
  parent.addChild(t);
  return t;
}

function isOemMode(mode) {
  return mode === 'oem_bt' || mode === 'oem' || mode === 'bt' || mode === '原车蓝牙模式';
}

const MAX_DEV_SLOTS = 5;

class CarPlayControlApp extends Application {
  onCreate() {
    ulog('onCreate v3');
    super.onCreate();
    this._built = false;
    this._pollTimer = null;
    this._visible = false;
    this._viewMode = 'main';
    this._switchLockUntil = 0;
    this._lastPollLog = 0;
    this._state = {
      mode: 'carplay',
      switching: false,
      connected: false,
      authStep: 'idle',
      wlanPaused: false,
      btName: 'Roewe eRX5',
      btStatusText: '自动寻呼手机中',
      btTag: 'hci0 UP',
      wifiSsid: '',
      wifiChannel: '',
      wifiTag: '等待就绪',
      phoneName: '未绑定设备',
      activeDeviceId: '',
      pairedDevices: [],
      stepTag: '待机',
      pairable: false,
    };
  }

  // 铺满主区 960x1104（保留顶部 48px 状态栏 + 底部 128px 空调栏），关闭 fast-render-mode 确保动态刷新
  getWindowConfig() {
    return {
      width: 960,
      height: 1104,
      top: 48,
      left: 0,
      animation: 'none',
      opaque: 1,
    };
  }

  _flush() {
    try {
      if (this._mainView && this._mainView.invalidate) this._mainView.invalidate();
      if (this._devView && this._devView.invalidate) this._devView.invalidate();
      if (this._confirmView && this._confirmView.invalidate) this._confirmView.invalidate();
      if (this._root && this._root.invalidate) this._root.invalidate();
      if (this.layerManager && this.layerManager.viewLayer && this.layerManager.viewLayer.invalidate) {
        this.layerManager.viewLayer.invalidate();
      }
      if (this.window && this.window.update) this.window.update();
    } catch (e) {}
  }

  _bindTap(container, handler, isForView) {
    let lastTap = 0;
    let target = container;
    if (typeof container.addChild === 'function') {
      // 在 CompositeView 按钮最顶层盖一层透明 responsive 触控层，确保不被 TextView/ImageView 吞事件
      const hit = new View();
      hit.left = 0;
      hit.top = 0;
      hit.width = container.width;
      hit.height = container.height;
      hit.background = 'transparent';
      hit.responsive = true;
      container.addChild(hit);
      target = hit;
    } else {
      container.responsive = true;
    }

    const resetOp = () => {
      try { container.opacity = 1.0; this._flush(); } catch (e) {}
    };
    target.addEventListener('touchstart', () => {
      if (Date.now() < this._switchLockUntil) return;
      if (isForView && this._viewMode !== isForView) return;
      try { container.opacity = 0.72; this._flush(); } catch (e) {}
    });
    target.addEventListener('touchcancel', resetOp);
    target.addEventListener('touchend', () => {
      resetOp();
      if (Date.now() < this._switchLockUntil) return;
      if (isForView && this._viewMode !== isForView) return;
      const now = Date.now();
      if (now - lastTap < 260) return;
      lastTap = now;
      try { handler(); } catch (e) { ulog('tap err: ' + e.message); }
    });
  }

  _buildUI() {
    if (this._built) return;
    try {
      const hostParent = this.layerManager && this.layerManager.viewLayer;
      if (!hostParent) {
        ulog('NO layerManager.viewLayer!');
        return;
      }

      try {
        this.layerManager.backgroundLayer.background = '#030407';
      } catch (e) {}

      const W = 960;
      const H = 1104;

      const root = addContainer(hostParent, 0, 0, W, H);
      this._root = root;

      // 纯静态黑曜石微光底图
      addImg(root, 'bg_obsidian.png', 0, 0, W, H);

      // ========== 主视图 ==========
      const mainView = addContainer(root, 0, 0, W, H);
      this._mainView = mainView;

      // 1. 顶栏（无副标题，经典 CarPlay C 弧图标 + 单行标题 + 右侧模式胶囊）
      addImg(mainView, 'icon_carplay.png', 44, 45, 62, 62);
      addText(mainView, 'CarPlay 控制中心', 126, 45, 480, 62, 38, '#F7F9FC', TextView.FontWeight.DemiBold, TextView.Align.Left);

      this._modePill = addBox(mainView, 686, 49, 230, 54, 27, 'rgba(24,36,48,0.72)', 'rgba(255,255,255,0.22)', 1);
      this._modeDot = addBox(mainView, 710, 69, 14, 14, 7, '#30D158', null, 0);
      this._modeText = addText(mainView, 'CarPlay 模式', 734, 49, 168, 54, 22, '#F2F6FC', TextView.FontWeight.DemiBold, TextView.Align.Left);

      // 2. 卡片 1 — 蓝牙链路
      this._btCardBg = addImg(mainView, 'card_glass.png', 44, 148, 872, 172);
      addImg(mainView, 'icon_bt.png', 76, 190, 88, 88);
      this._btCheck = addImg(mainView, 'icon_check.png', 124, 238, 42, 42);
      this._btCheck.visibility = VIS_NONE;
      addText(mainView, '蓝牙链路', 192, 174, 490, 40, 30, '#F6F8FC', TextView.FontWeight.DemiBold);
      this._btNameTxt = addText(mainView, 'Roewe eRX5', 192, 219, 490, 32, 22, 'rgba(232,239,250,0.88)', TextView.FontWeight.Normal);
      this._btStatusTxt = addText(mainView, '自动寻呼手机中', 192, 254, 490, 28, 19, 'rgba(182,194,214,0.72)', TextView.FontWeight.Normal);
      this._btTagBg = addImg(mainView, 'pill_blue.png', 716, 210, 162, 48);
      this._btTagTxt = addText(mainView, 'hci0 UP', 716, 210, 162, 48, 20, '#C7E4FF', TextView.FontWeight.DemiBold, TextView.Align.Center);

      // 3. 卡片 2 — 5GHz 直连通道
      this._wifiCardBg = addImg(mainView, 'card_glass.png', 44, 344, 872, 172);
      addImg(mainView, 'icon_wifi.png', 76, 386, 88, 88);
      this._wifiCheck = addImg(mainView, 'icon_check.png', 124, 434, 42, 42);
      this._wifiCheck.visibility = VIS_NONE;
      addText(mainView, '5GHz 直连通道', 192, 370, 490, 40, 30, '#F6F8FC', TextView.FontWeight.DemiBold);
      this._wifiInfoTxt = addText(mainView, '等待通道就绪', 192, 415, 490, 32, 22, 'rgba(232,239,250,0.88)', TextView.FontWeight.Normal);
      this._wifiSubTxt = addText(mainView, '无外网（保留手机 5G）', 192, 450, 490, 28, 19, 'rgba(182,194,214,0.72)', TextView.FontWeight.Normal);
      this._wifiTagBg = addImg(mainView, 'pill_green.png', 716, 406, 162, 48);
      this._wifiTagTxt = addText(mainView, '等待就绪', 716, 406, 162, 48, 20, '#B8F5C8', TextView.FontWeight.DemiBold, TextView.Align.Center);

      // 4. 卡片 3 — 已绑定设备 ›（点击进入历史设备切换页）
      const cardPhoneTouch = addContainer(mainView, 44, 540, 872, 172);
      this._phoneCardBg = addImg(cardPhoneTouch, 'card_glass.png', 0, 0, 872, 172);
      addImg(cardPhoneTouch, 'icon_phone.png', 32, 42, 88, 88);
      this._phoneCheck = addImg(cardPhoneTouch, 'icon_check.png', 80, 90, 42, 42);
      this._phoneCheck.visibility = VIS_NONE;
      addText(cardPhoneTouch, '已绑定设备  ›', 148, 26, 490, 40, 30, '#F6F8FC', TextView.FontWeight.DemiBold);
      this._phoneNameTxt = addText(cardPhoneTouch, '未绑定设备', 148, 71, 490, 32, 22, 'rgba(232,239,250,0.88)', TextView.FontWeight.Normal);
      this._bindHintTxt = addText(cardPhoneTouch, '上车自动回连 · 点此切换设备', 148, 106, 510, 28, 19, 'rgba(182,194,214,0.72)', TextView.FontWeight.Normal);
      this._stepTagBg = addImg(cardPhoneTouch, 'pill_neutral.png', 672, 62, 162, 48);
      this._stepTagTxt = addText(cardPhoneTouch, '待机', 672, 62, 162, 48, 20, '#EBF1FA', TextView.FontWeight.DemiBold, TextView.Align.Center);
      this._bindTap(cardPhoneTouch, () => this._showDevicesView(), 'main');

      // 5. 大主按钮 — 立即重新连接
      const btnReconn = addContainer(mainView, 44, 752, 872, 112);
      this._btnReconnBg = addImg(btnReconn, 'btn_primary.png', 0, 0, 872, 112);
      this._btnReconnLabel = addText(btnReconn, '立即重新连接', 0, 0, 872, 112, 32, '#FFFFFF', TextView.FontWeight.DemiBold, TextView.Align.Center);
      this._btnReconnSub = addText(btnReconn, '请先切回 CarPlay 模式', 0, 62, 872, 32, 19, 'rgba(255,214,130,0.78)', TextView.FontWeight.Normal, TextView.Align.Center);
      this._btnReconnSub.visibility = VIS_NONE;
      this._bindTap(btnReconn, () => {
        if (isOemMode(this._state.mode) || this._state.switching) return;
        this._dispatch('reconnect');
      }, 'main');

      // 6. 次按钮行
      const btnToggle = addContainer(mainView, 44, 890, 424, 100);
      this._btnToggleBg = addImg(btnToggle, 'btn_secondary.png', 0, 0, 424, 100);
      this._btnToggleTxt = addText(btnToggle, '切换原车蓝牙', 0, 0, 424, 100, 28, '#F2F5FA', TextView.FontWeight.DemiBold, TextView.Align.Center);
      this._bindTap(btnToggle, () => {
        if (this._state.switching) return;
        const toCarPlay = isOemMode(this._state.mode);
        this._state.switching = true;
        this._renderMain();
        this._dispatch(toCarPlay ? 'switch_carplay' : 'switch_oem_bt');
      }, 'main');

      const btnPair = addContainer(mainView, 492, 890, 424, 100);
      this._btnPairBg = addImg(btnPair, 'btn_secondary.png', 0, 0, 424, 100);
      this._btnPairTxt = addText(btnPair, '配对新手机', 0, 0, 424, 100, 28, '#F2F5FA', TextView.FontWeight.DemiBold, TextView.Align.Center);
      this._bindTap(btnPair, () => {
        if (this._state.switching) return;
        const nextPair = !this._state.pairable;
        this._state.pairable = nextPair;
        this._renderMain();
        this._dispatch(nextPair ? 'start_pair' : 'stop_pair');
      }, 'main');

      // 7. 底部极简提示（无 IP / 端口调试信息）
      addText(mainView, '熄火重启默认恢复 CarPlay 模式', 44, 1030, 872, 36, 21, 'rgba(176,186,204,0.62)', TextView.FontWeight.Normal, TextView.Align.Center);

      // ========== 已绑定设备历史切换子页（默认移出屏幕+隐藏） ==========
      const devView = addContainer(root, 2000, 0, W, H);
      devView.visibility = VIS_NONE;
      this._devView = devView;

      // 顶栏：大号苹果风圆形返回箭头（84x84 视觉 / 112x112 触控热区，行车易点） + 标题
      const btnBack = addContainer(devView, 30, 26, 112, 108);
      addImg(btnBack, 'icon_back.png', 14, 10, 84, 84);
      this._bindTap(btnBack, () => this._showMainView(), 'devices');

      addText(devView, '已绑定设备', 150, 36, 500, 84, 38, '#F7F9FC', TextView.FontWeight.DemiBold, TextView.Align.Left);
      addText(devView, '轻触卡片切换默认设备 · 点右侧删除需二次确认', 48, 134, 864, 34, 21, 'rgba(182,194,214,0.75)', TextView.FontWeight.Normal, TextView.Align.Left);

      this._devSlots = [];
      for (let i = 0; i < MAX_DEV_SLOTS; i++) {
        const slotY = 192 + i * 150;
        const slot = addContainer(devView, 34, slotY - 10, 892, 148);
        slot.visibility = VIS_NONE;

        const bg = addImg(slot, 'dev_card.png', 0, 0, 892, 148);
        const ico = addImg(slot, 'icon_phone.png', 36, 30, 88, 88);
        const nameTxt = addText(slot, '', 146, 36, 354, 42, 29, '#F6F8FC', TextView.FontWeight.DemiBold);
        const macTxt = addText(slot, '', 146, 82, 354, 30, 19, 'rgba(159,178,204,0.82)', TextView.FontWeight.Normal);
        const badgeBg = addImg(slot, 'pill_neutral.png', 514, 50, 162, 48);
        const badgeTxt = addText(slot, '点击切换', 514, 50, 162, 48, 20, '#EBF1FA', TextView.FontWeight.DemiBold, TextView.Align.Center);

        // 左侧切换热区（0..692）与右侧删除按钮（698..860）完全物理隔离，避免误触
        const switchZone = addContainer(slot, 0, 0, 690, 148);
        const delBtn = addContainer(slot, 698, 42, 162, 64);
        addImg(delBtn, 'pill_red.png', 6, 0, 150, 64);
        addText(delBtn, '删除', 6, 0, 150, 64, 22, '#FFD2D6', TextView.FontWeight.DemiBold, TextView.Align.Center);

        const slotObj = {
          root: slot,
          bg: bg,
          ico: ico,
          nameTxt: nameTxt,
          macTxt: macTxt,
          badgeBg: badgeBg,
          badgeTxt: badgeTxt,
          devId: '',
          devName: '',
        };
        this._bindTap(switchZone, () => {
          if (!slotObj.devId) return;
          if (slotObj.devId === this._state.activeDeviceId) return;
          this._state.activeDeviceId = slotObj.devId;
          this._renderDevices();
          this._dispatch('select_device', slotObj.devId);
        }, 'devices');
        this._bindTap(delBtn, () => {
          if (!slotObj.devId) return;
          this._openDeleteConfirm(slotObj.devId, slotObj.devName || slotObj.devId);
        }, 'devices');
        this._devSlots.push(slotObj);
      }

      this._devEmptyTxt = addText(devView, '暂无已配对手机，请先返回点击「配对新手机」', 44, 360, 872, 60, 24, 'rgba(182,194,214,0.75)', TextView.FontWeight.Normal, TextView.Align.Center);
      this._devEmptyTxt.visibility = VIS_NONE;

      addText(devView, '当前使用设备会在上车时优先自动回连', 44, 1030, 872, 36, 21, 'rgba(176,186,204,0.62)', TextView.FontWeight.Normal, TextView.Align.Center);

      // ========== 删除二次确认 Liquid Glass 弹窗 ==========
      const confirmView = addContainer(root, 2000, 0, W, H);
      confirmView.visibility = VIS_NONE;
      this._confirmView = confirmView;
      this._pendingDeleteMac = '';

      const mask = addBox(confirmView, 0, 0, W, H, 0, 'rgba(3,5,10,0.72)', null, 0);
      this._bindTap(mask, () => this._closeDeleteConfirm(), 'confirm');

      const modal = addContainer(confirmView, 86, 348, 788, 408);
      addImg(modal, 'modal_glass.png', 0, 0, 788, 408);
      // 阻止点击卡片空白处穿透到 mask
      const modalShield = addBox(modal, 14, 14, 760, 380, 48, 'transparent', null, 0);
      modalShield.responsive = true;

      addText(modal, '删除已绑定设备？', 54, 54, 680, 52, 34, '#FFFFFF', TextView.FontWeight.DemiBold, TextView.Align.Center);
      this._confirmNameTxt = addText(modal, '', 54, 120, 680, 40, 26, '#E8EFFA', TextView.FontWeight.DemiBold, TextView.Align.Center);
      this._confirmHintTxt = addText(modal, '移除后将清除蓝牙配对信息，下次使用需重新配对', 54, 166, 680, 34, 20, 'rgba(182,194,214,0.78)', TextView.FontWeight.Normal, TextView.Align.Center);

      const btnCancel = addContainer(modal, 56, 248, 318, 96);
      addImg(btnCancel, 'btn_cancel.png', 0, 0, 318, 96);
      addText(btnCancel, '取消', 0, 0, 318, 96, 28, '#F2F5FA', TextView.FontWeight.DemiBold, TextView.Align.Center);
      this._bindTap(btnCancel, () => this._closeDeleteConfirm(), 'confirm');

      const btnDoDelete = addContainer(modal, 414, 248, 318, 96);
      addImg(btnDoDelete, 'btn_danger.png', 0, 0, 318, 96);
      addText(btnDoDelete, '确认删除', 0, 0, 318, 96, 28, '#FFFFFF', TextView.FontWeight.DemiBold, TextView.Align.Center);
      this._bindTap(btnDoDelete, () => {
        const mac = this._pendingDeleteMac;
        this._closeDeleteConfirm();
        if (!mac) return;
        // 乐观更新本地列表，手感瞬时响应
        const remain = (Array.isArray(this._state.pairedDevices) ? this._state.pairedDevices : [])
          .filter(d => String(d.id || '').toUpperCase() !== mac);
        this._state.pairedDevices = remain;
        if (String(this._state.activeDeviceId || '').toUpperCase() === mac) {
          this._state.activeDeviceId = remain.length ? String(remain[0].id || '').toUpperCase() : '';
        }
        this._renderDevices();
        this._dispatch('delete_device', mac);
      }, 'confirm');

      this._built = true;
      this._renderMain();
      this._renderDevices();
      this._flush();
      ulog('UI built OK v3');
    } catch (e) {
      ulog('_buildUI ERR: ' + e.message + ' ' + (e.stack || ''));
    }
  }

  _showMainView() {
    ulog('show main view');
    this._switchLockUntil = Date.now() + 260;
    this._viewMode = 'main';
    this._pendingDeleteMac = '';
    if (this._confirmView) {
      this._confirmView.left = 2000;
      this._confirmView.visibility = VIS_NONE;
    }
    if (this._mainView) {
      this._mainView.left = 0;
      this._mainView.visibility = VIS_VISIBLE;
    }
    if (this._devView) {
      this._devView.left = 2000;
      this._devView.visibility = VIS_NONE;
    }
    this._renderMain();
    this._flush();
  }

  _showDevicesView() {
    ulog('show devices view');
    this._switchLockUntil = Date.now() + 260;
    this._viewMode = 'devices';
    this._pendingDeleteMac = '';
    if (this._confirmView) {
      this._confirmView.left = 2000;
      this._confirmView.visibility = VIS_NONE;
    }
    if (this._mainView) {
      this._mainView.left = 2000;
      this._mainView.visibility = VIS_NONE;
    }
    if (this._devView) {
      this._devView.left = 0;
      this._devView.visibility = VIS_VISIBLE;
    }
    this._renderDevices();
    this._flush();
    this._pollOnce();
  }

  _openDeleteConfirm(mac, name) {
    ulog('open delete confirm ' + mac);
    this._switchLockUntil = Date.now() + 260;
    this._pendingDeleteMac = mac;
    this._viewMode = 'confirm';
    if (this._confirmNameTxt) this._confirmNameTxt.text = name + '  (' + mac + ')';
    if (this._confirmView) {
      this._confirmView.left = 0;
      this._confirmView.visibility = VIS_VISIBLE;
    }
    this._flush();
  }

  _closeDeleteConfirm() {
    this._switchLockUntil = Date.now() + 220;
    this._pendingDeleteMac = '';
    this._viewMode = 'devices';
    if (this._confirmView) {
      this._confirmView.left = 2000;
      this._confirmView.visibility = VIS_NONE;
    }
    this._flush();
  }

  _applyPill(img, txt, pngFile, fg, label) {
    try {
      const src = RES_DIR + pngFile;
      if (img.src !== src) img.src = src;
      txt.color = fg;
      txt.text = label;
    } catch (e) {}
  }

  _renderMain() {
    if (!this._built) return;
    const s = this._state;
    const oem = isOemMode(s.mode);

    // 顶栏模式胶囊
    if (oem) {
      this._modePill.background = 'rgba(58,46,20,0.78)';
      this._modePill.borderColor = 'rgba(255,196,77,0.45)';
      this._modeDot.background = '#FFC44D';
      this._modeText.text = '原车蓝牙模式';
      this._modeText.color = '#FFE4A8';
    } else {
      this._modePill.background = 'rgba(24,36,48,0.72)';
      this._modePill.borderColor = 'rgba(255,255,255,0.22)';
      this._modeDot.background = '#30D158';
      this._modeText.text = 'CarPlay 模式';
      this._modeText.color = '#F2F6FC';
    }

    // 认证分步高光 + ✅ 完成状态机
    const authStep = oem ? 'idle' : (s.connected ? 'connected' : (s.authStep || 'idle'));
    const btDone = authStep === 'bt_done_wait_wifi' || authStep === 'wifi_done_connecting' || authStep === 'connected';
    const wifiDone = authStep === 'wifi_done_connecting' || authStep === 'connected';
    const sessDone = authStep === 'connected';
    const setBg = (el, active) => {
      const target = RES_DIR + (active ? 'dev_card_active.png' : 'card_glass.png');
      if (el && el.src !== target) el.src = target;
    };
    setBg(this._btCardBg, !oem && (authStep === 'bt_connecting' || (authStep === 'idle' && !!s.pairable)));
    setBg(this._wifiCardBg, !oem && authStep === 'bt_done_wait_wifi');
    setBg(this._phoneCardBg, !oem && (authStep === 'wifi_done_connecting' || authStep === 'connected'));
    if (this._btCheck) this._btCheck.visibility = btDone ? VIS_VISIBLE : VIS_NONE;
    if (this._wifiCheck) this._wifiCheck.visibility = wifiDone ? VIS_VISIBLE : VIS_NONE;
    if (this._phoneCheck) this._phoneCheck.visibility = sessDone ? VIS_VISIBLE : VIS_NONE;

    // 蓝牙链路
    this._btNameTxt.text = s.btName || 'Roewe eRX5';
    this._btStatusTxt.text = s.btStatusText || (oem ? '原车蓝牙接管中' : '自动寻呼手机中');
    if (oem) {
      this._applyPill(this._btTagBg, this._btTagTxt, 'pill_amber.png', '#FFE4A8', s.btTag || 'OEM BT');
    } else if (btDone) {
      this._applyPill(this._btTagBg, this._btTagTxt, 'pill_green.png', '#B8F5C8', '已认证');
    } else {
      this._applyPill(this._btTagBg, this._btTagTxt, 'pill_blue.png', '#C7E4FF', s.btTag || 'hci0 UP');
    }

    // 5GHz 直连通道
    const ch = s.wifiChannel ? ('信道 ' + s.wifiChannel) : '';
    const ssid = s.wifiSsid || '';
    this._wifiInfoTxt.text = (ch && ssid) ? (ch + ' · ' + ssid) : (ssid || ch || '等待通道就绪');
    if (this._wifiSubTxt) {
      this._wifiSubTxt.text = s.wlanPaused ? '车机 Wi-Fi 已暂停防干扰（保留手机 5G）' : '无外网（保留手机 5G）';
    }
    if (oem) {
      this._applyPill(this._wifiTagBg, this._wifiTagTxt, 'pill_neutral.png', '#D0D8E4', s.wifiTag || '待机');
    } else if (s.wlanPaused) {
      this._applyPill(this._wifiTagBg, this._wifiTagTxt, 'pill_emerald_active.png', '#ECFFF2', '已防干扰');
    } else {
      this._applyPill(this._wifiTagBg, this._wifiTagTxt, 'pill_green.png', '#B8F5C8', s.wifiTag || '5G READY');
    }

    // 已绑定设备
    this._phoneNameTxt.text = s.phoneName || '未绑定设备';
    this._bindHintTxt.text = s.pairable ? '可被发现 · 等待新手机配对' : '上车自动回连 · 点此切换设备';
    const step = s.stepTag || '待机';
    if (step === '已连接') {
      this._applyPill(this._stepTagBg, this._stepTagTxt, 'pill_green.png', '#B8F5C8', step);
    } else if (step === '蓝牙认证' || step === '蓝牙唤醒' || step === '切 5GHz' || step === '连接中') {
      this._applyPill(this._stepTagBg, this._stepTagTxt, 'pill_blue.png', '#C7E4FF', step);
    } else {
      this._applyPill(this._stepTagBg, this._stepTagTxt, 'pill_neutral.png', '#EBF1FA', step);
    }

    // 主按钮
    if (oem) {
      this._btnReconnBg.src = RES_DIR + 'btn_primary_disabled.png';
      this._btnReconnLabel.top = -12;
      this._btnReconnLabel.color = 'rgba(210,218,226,0.52)';
      this._btnReconnSub.visibility = VIS_VISIBLE;
    } else {
      this._btnReconnBg.src = RES_DIR + 'btn_primary.png';
      this._btnReconnLabel.top = 0;
      this._btnReconnLabel.color = '#FFFFFF';
      this._btnReconnSub.visibility = VIS_NONE;
    }

    // 左次按钮
    if (oem) {
      this._btnToggleBg.src = RES_DIR + 'btn_secondary_green.png';
      this._btnToggleTxt.text = s.switching ? '切换中...' : '切回 CarPlay 模式';
      this._btnToggleTxt.color = '#D2FCE0';
    } else {
      this._btnToggleBg.src = RES_DIR + 'btn_secondary.png';
      this._btnToggleTxt.text = s.switching ? '切换中...' : '切换原车蓝牙';
      this._btnToggleTxt.color = '#F2F5FA';
    }

    // 右次按钮
    if (s.pairable) {
      this._btnPairBg.src = RES_DIR + 'btn_secondary_blue.png';
      this._btnPairTxt.text = '结束配对模式';
      this._btnPairTxt.color = '#DCEEFF';
    } else {
      this._btnPairBg.src = RES_DIR + 'btn_secondary.png';
      this._btnPairTxt.text = '配对新手机';
      this._btnPairTxt.color = '#F2F5FA';
    }

    this._flush();
  }

  _renderDevices() {
    if (!this._built) return;
    const devs = Array.isArray(this._state.pairedDevices) ? this._state.pairedDevices : [];
    const activeId = (this._state.activeDeviceId || '').toUpperCase();
    this._devEmptyTxt.visibility = devs.length === 0 ? VIS_VISIBLE : VIS_NONE;

    for (let i = 0; i < MAX_DEV_SLOTS; i++) {
      const slot = this._devSlots[i];
      if (i >= devs.length) {
        slot.root.visibility = VIS_NONE;
        slot.root.left = 2000;
        slot.devId = '';
        continue;
      }
      const d = devs[i];
      const mac = String(d.id || '').toUpperCase();
      const isActive = (activeId && mac === activeId) || (!activeId && i === 0);
      slot.devId = mac;
      slot.devName = d.name || mac;
      slot.nameTxt.text = d.name || mac;
      slot.macTxt.text = mac;
      slot.root.left = 34;
      slot.root.visibility = VIS_VISIBLE;

      if (isActive) {
        slot.bg.src = RES_DIR + 'dev_card_active.png';
        slot.ico.src = RES_DIR + 'icon_phone_active.png';
        slot.nameTxt.color = '#FFFFFF';
        slot.macTxt.color = '#A8E8BE';
        this._applyPill(slot.badgeBg, slot.badgeTxt, 'pill_emerald_active.png', '#ECFFF2', '当前使用');
      } else {
        slot.bg.src = RES_DIR + 'dev_card.png';
        slot.ico.src = RES_DIR + 'icon_phone.png';
        slot.nameTxt.color = '#E8EFFA';
        slot.macTxt.color = 'rgba(147,166,192,0.85)';
        this._applyPill(slot.badgeBg, slot.badgeTxt, 'pill_neutral.png', '#D4DFEE', '点击切换');
      }
    }
    this._flush();
  }

  _dispatch(action, id) {
    ulog('action=' + action + ' id=' + (id || ''));
    let path = '/api/action?a=' + encodeURIComponent(action);
    if (id) path += '&id=' + encodeURIComponent(id);
    httpGetJson(CTL_PORT, path, () => {
      setTimeout(() => this._pollOnce(), 450);
    }, 2000);
  }

  _pollOnce() {
    httpGetJson(CTL_PORT, '/api/state?t=' + Date.now(), (err, data) => {
      if (err || !data) {
        ulog('poll err: ' + (err ? err.message : 'empty'));
        return;
      }
      const now = Date.now();
      if (now - this._lastPollLog > 8000) {
        this._lastPollLog = now;
        ulog('poll ok: phone=' + (data.phoneName || '') + ' ssid=' + (data.wifiSsid || '') + ' mode=' + (data.mode || ''));
      }
      this._state = Object.assign({}, this._state, data);
      if (this._viewMode === 'main') this._renderMain();
      else if (this._viewMode === 'devices') this._renderDevices();
    }, 1500);
  }

  _startPolling() {
    this._stopPolling();
    this._pollOnce();
    this._pollTimer = setInterval(() => {
      if (this._visible) this._pollOnce();
    }, 1600);
  }

  _stopPolling() {
    if (this._pollTimer) {
      try { clearInterval(this._pollTimer); } catch (e) {}
      this._pollTimer = null;
    }
  }

  _routeOnShow() {
    httpGetJson(HOST_PORT, '/status', (err, data) => {
      if (!err && data && data.connected) {
        ulog('connected -> /show & hidePage');
        httpGetJson(HOST_PORT, '/show', function () {}, 1000);
        setTimeout(() => { try { this.hidePage(); } catch (e) {} }, 80);
        return;
      }
      this._visible = true;
      this._buildUI();
      this._showMainView();
      this._startPolling();
    }, 800);
  }

  onStart() {
    ulog('onStart v3');
    super.onStart();
    this._buildUI();
  }

  onShow() {
    ulog('onShow v3');
    try { if (this.window) this.window.background = '#030407'; } catch (e) {}
    this._routeOnShow();
  }

  onLink() {
    ulog('onLink v3');
    this._routeOnShow();
  }

  onHide() {
    ulog('onHide v3');
    this._visible = false;
    this._stopPolling();
  }

  onStop() {
    ulog('onStop v3');
    this._visible = false;
    this._stopPolling();
  }

  onDestroy() {
    ulog('onDestroy v3');
    this._visible = false;
    this._stopPolling();
    super.onDestroy();
  }
}

module.exports = CarPlayControlApp;
