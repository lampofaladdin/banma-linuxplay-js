# 荣威 ei6 LinuxPlay

2017 款混动荣威 ei6 的无线 CarPlay 适配资料。来源为贡献者提供的《荣威ei6-LinuxPlay进度-20261221.zip》，基于 ER6 的 JavaScript 宿主。实车结果由贡献者于 2026-12-21 记录。本目录以仓库 `main` 的 `fb17ba1` 为 ER6 对照基线。

| 项目 | ei6 实车配置与结果 |
| --- | --- |
| 启动 | 冷启动后服务自启，约 30–40 秒自动回连 |
| 显示 | 960 × 1280 竖屏，CarPlay 请求 60 fps |
| 切屏 | 屏幕右侧悬浮按钮，在 CarPlay 与原厂界面之间切换 |
| 触摸 | `/dev/input/event5`，范围 X 0–959、Y 0–1279，校准值与 [ER6](../er6/linuxplay/touch_cal.json) 一致 |
| 媒体 | AAC 走 ALSA card0，原厂音量及静音同步测试通过 |
| 通话与导航 | 使用独立 Opus 播放链路，宿主提供 AEC 配置 |

- [实车验收记录](实车验收记录.md)记录当时上车测到了什么，以及需要补测的场景。
- [实车调试与参数](实车调试与参数.md)按启动、音频、画面、触摸和日志记录贡献者碰到的问题、动过的参数与当时结果。
- [与 ER6 的差异](与ER6的差异.md)记录可以借鉴的改动和各自的移植条件。
- [2026-12-22 进度更新](进度更新-20261222.md)记录悬浮按钮、切屏保活、音频延迟、AEC、均衡器与自动重连改动。
- [Wayland 悬浮层](overlay/README.md)保存贡献者的 C 源码、链接用 stub、两份 PNG 和车机实际使用的 BGRA 图层。
- [ei6 运行源码](linuxplay/README.md)保存独立维护的宿主、日常启动器和会话脚本。历史[启动器快照](reference/daily-ei6.js)继续保留用于对照。
- [ei6 宿主源码](linuxplay/host_er6.js)和[启动器源码](linuxplay/daily-er6.js)与 `er6/linuxplay/` 分开，后续 ei6 适配不再改 ER6 源码。

ER6 增量包的文件和安装流程见[发布与恢复](../docs/发布与恢复.md)。ei6 原生悬浮层仍需按[悬浮层说明](overlay/README.md)在目标车机上编译和安装。
