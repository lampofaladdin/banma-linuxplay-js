# 荣威 ei6 运行源码

这里保存荣威 ei6 独立维护的 JavaScript 宿主、日常启动器和会话脚本。2026-12-22 起的 ei6 改动放在本目录，`er6/linuxplay/` 的源码继续作为飞凡 ER6 版本维护。

| 源码 | 车机运行路径 | 说明 |
| --- | --- | --- |
| [host_er6.js](host_er6.js) | `/data/linuxplay/host_er6.js` | ei6 宿主，包含悬浮按钮、切屏保活、音频、AEC、均衡器和网页控制 |
| [daily-er6.js](daily-er6.js) | `/data/linuxplay/daily-er6.js` | ei6 日常启动器，负责断线退避重连，不再监听实体 MENU 键 |
| [hotspot-full-er6.sh](hotspot-full-er6.sh) | `/data/linuxplay/hotspot-full-er6.sh` | ei6 专属会话脚本，沿用原车机文件和锁路径 |

运行文件名继续保持 ei6 车机上已有的 `*_er6` 命名，避免改变现有服务和脚本入口。源码目录和版本维护已经与 ER6 分开。触摸校准、音量同步、蓝牙桥和原生辅助程序仍使用车上已有的共享运行文件。

原生悬浮层的 C 源码在 [../overlay/switch_overlay.c](../overlay/switch_overlay.c)。仓库不保存该原生程序的交叉编译产物，更新热区后必须重新编译并安装，不能只替换宿主脚本。
