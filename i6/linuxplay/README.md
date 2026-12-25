# 荣威 i6 运行源码

这里保存贡献者在 2018 款荣威 i6 上验证的 JavaScript 宿主、日常启动器和会话脚本。运行文件名继续使用 `*_er6`，对应车机上的现有服务入口，源码与本仓库的 `er6/linuxplay/` 分开维护。

| 源码 | 车机运行路径 | 说明 |
| --- | --- | --- |
| [host_er6.js](host_er6.js) | `/data/linuxplay/host_er6.js` | i6 媒体管线使用 PulseAudio 的 IIS0 sink |
| [daily-er6.js](daily-er6.js) | `/data/linuxplay/daily-er6.js` | 会话退出后 5 秒自动重拉，并保留 MENU 手动启动入口 |
| [hotspot-full-er6.sh](hotspot-full-er6.sh) | `/data/linuxplay/hotspot-full-er6.sh` | 使用 `bt-boot.sh`、原厂 P2P-GO 和原厂 DHCP，默认请求 30 fps |

## 必需配置

| 环境变量 | 用途 |
| --- | --- |
| `ER6_BT_MAC` | 必需，车机蓝牙适配器地址，会话启动时会与 `hciconfig hci0` 结果核对 |
| `ER6_AP_PASS` | 必需，车机 P2P-GO 热点密码，由启动器通过 iAP2 交给 iPhone |
| `ER6_AP_IF` | 可选，指定 P2P-GO 接口；缺省时从 `p2p-wlan0-N` 中动态发现 |
| `ER6_FPS` | 可选，默认 30，可选值为 30、60、90、120 |
| `ER6_AEC` | 可选，默认 1 |
| `ER6_BOOT_KEY_CLEAR` | 可选，默认 1；设为 0 可关闭开机首次清理 `keys.db` |
| `ER6_WIDTH`、`ER6_HEIGHT` | 可选，默认 960 × 1280 |

SSID 和热点信道优先从 `iw dev` 实际状态读取。实车参数通过服务环境或本车配置提供，仓库不保存车辆地址和热点凭据。

## 车机依赖

贡献者的车机还使用下面这些文件，原提交包没有包含其源码：

- `/data/linuxplay/bt-boot.sh`，负责 BCM4339 固件加载和 hci0 初始化。
- `/data/linuxplay/ap_pass.sh` 与 `/data/linuxplay/netd_cmd.pl`，负责让原厂 P2P-GO 的密码与会话配置一致。
- `/data/linuxplay/udpshim.js`，规避内核 3.14 的 IPv6 绑定错误。
- `/data/linuxplay/logkeep.js`，供 Node 进程加载日志辅助。
- `/data/carplay/node2.sh`，贡献者用它替换过车机上内容不完整的 `node.sh`。

会话脚本会在缺少 `ap_pass.sh` 时继续运行并打印非致命提示。其它依赖仍需要按目标车机补齐。

## 媒体与启动行为

`host_er6.js` 的媒体音频管线使用：

```text
pulsesink device=alsa_output.platform-primary_sound.analog-stereo sync=false
```

该路由对应实车 ASP 的 Primary Route 3。默认 ALSA sink 在贡献者车上无法通过当前功放路由出声。

日常启动器在会话退出后 5 秒重拉一次。会话在开机后的第一次运行时可以备份并清空残留 `keys.db`，借助 `/tmp/.lp_boot_clear` 避免 5 秒重拉时重复清理。

## 引擎补丁

贡献者实车需要把引擎中的两处 45000 ms 网络交接超时改为 180000 ms。补丁见 [run-network-deadline-180s.patch](../patches/run-network-deadline-180s.patch)，目标文件是 `build/engine/run.js`。应用前先备份，并按目标版本检查上下文。

## 离线检查

```sh
node --check i6/linuxplay/host_er6.js
node --check i6/linuxplay/daily-er6.js
sh -n i6/linuxplay/hotspot-full-er6.sh
python3 -m py_compile i6/tools/recon_car.py
patch --dry-run -p1 -d <含 build/engine/run.js 的引擎目录> < i6/patches/run-network-deadline-180s.patch
```
