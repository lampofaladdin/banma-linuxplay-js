# 荣威 ei6 Wayland 悬浮层

这里保存 2026-12-21 贡献者快照中的悬浮按钮原始素材及 C 源码。实际界面切换由宿主处理。这个 Wayland 进程只绘制按钮，并把表面的触摸范围限制在按钮热区。

| 文件 | 用途 |
| --- | --- |
| [switch_overlay.c](switch_overlay.c) | 原生客户端，通过 `wl_compositor`、`wl_shm` 和旧版 `wl_shell` 显示透明按钮层 |
| [libc_stub.c](libc_stub.c)、[wl_stub.c](wl_stub.c) | 旧车机 ABI 的原始链接占位文件，运行时使用车机上的真实库 |
| [switch_btn.png](switch_btn.png) | 64 × 144 的单个按钮图标 |
| [switch_btn_full.png](switch_btn_full.png) | 1024 × 1376 的透明 PNG 全图，对应 GStreamer 回退路径 |
| [switch_btn_full.raw.gz](switch_btn_full.raw.gz) | 原生客户端实车使用的 960 × 1280 预乘 BGRA 图层，归档时做了无损 gzip 压缩 |

屏幕坐标以左上角为原点。实车 BGRA 图层中，右侧按钮渲染位置为 `(896, 568)`，尺寸为 64 × 144。2026-12-22 起点击热区收紧为 `(880, 552, 80, 176)`，坐标依次为 X、Y、宽、高。C 客户端对 `wl_surface` 设置该输入区域，宿主 `BTN_HOT` 也按同一坐标判断按下和松手是否命中。

要提取原始图层供本地核对，可以在本目录运行：

```sh
gzip -dc switch_btn_full.raw.gz > /tmp/ei6-switch_btn_full.raw
sha256sum /tmp/ei6-switch_btn_full.raw
```

解压后为 **4,915,200 字节**，每行 **3,840 字节**，SHA-256 为 `ee2cd30305468739a1da667baa79df362a0ba0cba36366c91a490d0da7c1d3e1`。客户端接收图层文件路径，车上默认路径为 `/data/linuxplay/switch_btn_full.raw`。客户端 C 源码依赖旧版 Wayland ABI。当前仓库仅在开发机核查了源码语法和素材，实车效果来自贡献者的快照记录。


仓库只保存 `switch_overlay.c` 和素材，不包含可部署的 ARM 二进制。仅更新 C 源码不会改变车上正在运行的输入区域；部署采用新热区的宿主前，必须按目标车机的旧 Wayland ABI 重新编译并安装 `switch_overlay`，或者继续让宿主使用与旧二进制一致的热区。
