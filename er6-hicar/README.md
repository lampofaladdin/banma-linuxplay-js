# ER6 HiCar（HelloCar）

2020 款荣威/飞凡 ER6 上另一条独立的手机互联路线：用 [HelloCar](https://github.com/Aki894/HelloCar) 在车机上跑一个独立的 Linux 无线 HiCar 接收端（面向华为 HarmonyOS 手机）。与 [LinuxPlay](https://github.com/Roylyl/LinuxPlay)（适配苹果手机 iPhone 的无线 CarPlay）路线互斥——两者都要停原厂蓝牙、占用车机热点和屏幕，不能同时运行。

适配对象：2020 款荣威 ER6 620 智享版（车机 V3.1.0 / 770883P，Linux 4.4.84 armv7，无内核 `rfcomm.ko`；手机为华为 Mate 30 Pro 5G，HarmonyOS 4.2.0，HiCar 14.2.0.400）。

| 项目 | ER6 实车配置与结果 |
| --- | --- |
| 启动 | 开机自启（systemd `hellocar-daily.service`）：等原厂 `bt.service` + 车机热点 → 启动会话；冷启动验证通过 |
| 显示 | 960×1280 竖屏满铺（HiSight / DMSDP / 媒体 Config 统一按 960×1280 协商） |
| 触摸 | 车机 `/dev/input/event*` → 960×1280 触摸坐标回传；实车确认可用 |
| 声音 | 手机音频 → `aplay` 直写 ALSA card0；实车确认有声音（冷启动后需按一次方向盘“下一首”，见验收记录） |
| 认证 | HiChain 3 轮 + HarmonyOS 14.2 的 oper_type 4 通知信封；之后进入 TCP / DMSDP / HiSight 媒体 |
| 连接前提 | 原厂界面打开车机 Wi-Fi 热点，并断开外部 Wi-Fi/热点（`wlan0`） |

## 资料位置

- HelloCar fork（带 ER6 适配）：<https://github.com/LF2023/HelloCar>（上游 <https://github.com/Aki894/HelloCar>）
- 安装包与作业资料：GitHub <https://github.com/LF2023/er6car> ｜ Gitee <https://gitee.com/lf5949/er6car>（含 `update.json` 更新清单）

## 本目录文档

- [升级操作文档](升级操作文档.md)：在已有维护环境下的应用层安装、启动、连接手机与开机自启步骤。
- [实车验收记录](实车验收记录.md)：哪些在实车上验证过、证据是什么、哪些还没验证。
- [技术要点](技术要点.md)：为什么不能直接用上游 HelloCar、ER6 上改了哪些东西。
- [版本与安装](版本与安装.md)：安装包、`install.sh`、`hellocar-session.sh` 与开机自启。
