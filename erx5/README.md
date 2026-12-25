# Roewe eRX5 (`ti_ip31`) Wireless Apple CarPlay

作者 / Author: **Gemini Neon**

专为荣威 eRX5（`ti_ip31` / AliOS / YunOS / `960×1280` 竖屏 / BCM4339 单射频）打造的 **无线 Apple CarPlay + 原生 Liquid Glass 控制中心** 稳定套件。

![Roewe eRX5 Wireless CarPlay Poster](docs/images/feature-poster.jpg)

![CarPlay Control Center Preview](docs/images/control-center-preview.jpg)

## 核心特性

- **原生 Liquid Glass 控制中心**（`yunos/ui/view`，零 WebView、零动画、满屏 `960×1104` 无白边）
  - 实时 **分步认证高光 + ✅ 完成徽章**（蓝牙认证 → 等待 5G 接入 → 建立会话 → 自动跳转，严格单调递增不倒退）
  - **已绑定设备管理页**：大号苹果风返回键、点选切换默认设备、红色删除按钮 + 二次确认弹窗
  - **CarPlay ↔ 原车蓝牙** 热切换，一键「配对新手机」（新机连上后自动退出 `ISCAN` 可被发现模式）
- **稳定低延迟无线与音视频**
  - `5GHz 40MHz` 自适应协商（`CP_AP_BW=auto`，连续 2 次交接无 STA 自动降级 `20MHz` 避开 BCM4339 80MHz VHT Bug）
  - 连接 CarPlay 后通过 `wpa_ctrl` 安全暂停 `wlan0` 后台扫频（`SCAN_INTERVAL 3600`），断连/退出自动恢复（不 `down` 接口、不伤 `p2p-wlan0-0`）
  - **动态冻结原厂高德/斑马地图**（`SIGSTOP` while visible → CPU `0.0%`，切回/倒车/空调/断连/退出毫秒级 `SIGCONT` 秒恢复）
  - **30 FPS 黄金平衡帧率** + **`512KB / 12 帧` 实时视频队列** + **异步变化检测 `pactl`** + **`MIC_COMPLEXITY='4'`**（车机实测 Opus 编码提速 **`7.1×`**，省下 `38.7%` 单核 CPU）
- **原厂级交互体验**
  - **完整保留底部 `128px` 空调条**，点击空调弹出原车界面，5s 无操作自动回跳 CarPlay
  - **倒车 / 360° 第一优先级**：自动切出影像，音乐音量 **`0.5s` 串行平滑渐降到 50%**、退出 `0.5s` 缓升恢复（不影响通话与雷达）
  - **原车 `KALAOK_ACC:MainAudio` 音源接管** + 酷我音乐开机被动启动，切歌不抢歌
  - **方向盘按键**：`403` 下一曲 / `402` 上一曲；`169` 电话键 **短按接听 (`index=1`) / 长按 ≥700ms 挂断 (`index=3`)**；实体主页键 `139` 返回车机
  - **全双工车内麦克风**：直采 `arecord -D plughw:3,0`（`HEROHOSTIOSD0`），绕开静音 `multicapture`；修复 `media.js` RTP 头偏移 Bug（`h.writeUInt16BE(m.seq, 2)`）
- **全链路自愈（`host-loop.sh` v8）**
  - 自动守护 `ctl-daemon`、`hci0`、`bt_agent`、`sdpd`、`host3`；删光设备不死锁
  - 断连自动收起画面、停止音视频/麦克风流、释放 `KALAOK_ACC`、恢复 `wlan0` 与原厂地图

## 目录结构

```text
erx5-carplay-release/
├── car/
│   ├── host3-ip31.js            # CarPlay 宿主（音视频/控制/状态机/冻结地图/渐变）
│   ├── ctl-daemon.js            # 控制中心常驻守护 (127.0.0.1:17082)
│   ├── ktv-carplay-native.js    # 原生 yunos/ui/view 控制中心 UI
│   ├── ap-no-internet.sh        # 5GHz 并发热点自适应与 BSS 刷新
│   ├── bt-autopage.sh           # 可选温和蓝牙回连（默认关闭 BT_AUTOPAGE='0'）
│   ├── host-loop.sh             # 自愈守护循环 v8
│   ├── cp-ui-res.tar            # Liquid Glass 透明切图资源包（含 icon_check.png）
│   └── config.env.example       # 脱敏配置模板（零写死、无个人密码/MAC）
├── engine-patches/
│   └── PATCHES.md               # engine/media.js 与 engine/run.js 两处最小补丁说明
├── docs/images/                 # 纯模拟 UI 效果图与 Nano Banana 图标
├── install.sh                   # 备份 + 语法校验 + 安装脚本
├── rollback.sh                  # 一键回滚到安装前备份
└── README.md
```

## 快速安装与回滚

```sh
# 1. 上传到车机 /tmp/erx5-release/ 后执行：
sh /tmp/erx5-release/install.sh

# 2. 需要回滚到安装前状态时：
sh /tmp/erx5-release/rollback.sh
```

> 详见 `engine-patches/PATCHES.md`，按说明应用 `media.js` 与 `run.js` 的两处最小补丁并先做好备份。

## 安全红线

- **绝不运行** `/usr/bin/audio_mgr`（任何参数）
- **绝不覆盖** 原厂蓝牙 MAC
- **绝不修改** 360/倒车影像二进制、`ipk.ivi.com.jso` 或 `/system`
- 任何 JS 改动上线前必须先通过 `sh /data/carplay/node.sh --check <file>`

## 致谢

Author & Architecture: **Gemini Neon**
