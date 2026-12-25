# ER6 蓝牙固件加载取证结论（2026-12-14，纯只读分析）

样本：车端 `/usr/share/bluetooth-files/brcm_patchram_plus`（10748B，stripped ARMv7 Thumb，
sha256 29393734…）与 `CYW89342B1_002.002.014.0108.0166.hcd`（73532B，sha256 e1bad4a8…）。
工具：capstone 5.0.7（work/pylibs），脚本与产物均在 bt-rom-check/，未改 er6-build 任何文件。

## 1. 车端加载器行为（反汇编实锤，非公开源码推测）

- 支持 `--no2bytes`（帮助串 0x9f60："skips waiting for two byte confirmation …
  Newer chips do not generate these two bytes"）。
- 选项表 10 项（.data 0x123f0 起）：patchram/baudrate/bd_addr/enable_lpm/
  enable_hci/use_baudrate_for_download/scopcm/i2s/**no2bytes**/tosleep。
  no2bytes 回调 0x8dd0：置全局 **0x124d8 = 1**（no2bytes 标志）。
- `proc_patchram`（0x94f0）：发 Reset(0x0C03) → Download_Minidriver(0xFC2E) →
  **0x951c: 若 [0x124d8]==0（默认）则 0x9540 read(uart_fd, buffer, 2)**；
  --no2bytes 置 0x124d8=1 → 0x9528 bne 跳过该 read。随后 0x95be 起读 HCD 记录头循环下载。
  （0x124dc 是 tosleep，非零时 usleep，与 2 字节门控无关。）
  → 与公开 cm-10.1 版一致的"2 字节等待"在车端二进制中**确实存在且默认开启**。
- 全局变量：0x12328 uart_fd，0x1232c hcdfile_fd，0x124a8 stdout，
  0x124b8 baudrate，0x124c4 enable_hci，0x124c8 use_baudrate_for_download，
  0x124cc debug，0x124d8 no2bytes（read-2 门控），0x124dc tosleep。
- `--enable_hci`（0x991a）：ioctl TIOCSETD(15) + HCIUARTSETPROTO，成功后
  **while(1) pause()**（0x992c）——进程常驻不退出。
- "Done setting baudrate"（0x9634 内 0x96c0）仅在 baudrate>0 时打印，
  位于下载流程之前/之中，**不是固件完成信号**。

## 2. HCD 结构（parse_hcd.py）

382 条记录全部解析通过：381×Write_RAM(0xFC4C) + 末条 0xFC4E(len4, ffffffff)。
**无内嵌 minidriver 记录**——minidriver 由 ROM 对 0xFC2E 的响应提供。
首条记录含 "BRCMcfgS" 配置签名，目标地址 0x00220000 起。

## 3. 车端日志交叉验证（只读拉回）

- 23:13 bt-patch.log + /tmp/prp-patch.log：Reset×2 → CC → 0xFC2E → CC(00) 后
  **无任何 HCD 记录输出**；40s 等待超时后脚本继续。
  同日志 "Can't set line discipline: Device or resource busy" +
  "Can't initialize device: Invalid argument" 来自 **patchram 自己的 --enable_hci**
  （字符串 0xa0cc/0xa0ec 在其 .rodata），不是 hciattach 报的。
  EBUSY 原因：脚本先 `stty -F /dev/ttyS2`（另一个 fd 持有 tty），
  patchram 再设 N_HCI 线纪律被拒。hci0 从未注册 → "No such device"。
- 23:12 / 23:42 复位后基线：version 040E0C01011000080010080F000D42
  （HCI rev 8, LMP 0x1008, subver 0x0D42=3394），BD_ADDR 全 AA，
  LE features 首字节 0xFF（DLE=1），0x202F → status 0x01。
- 23:42 state A（仅停服务、不复位）：115200 下 Reset 超时 → 原厂运行态
  波特率≠115200 或流控状态不同；不能据此判断固件在/不在。
- 22:16 attach-up.log：hciattach 成功注册 hci0，up 时第 58 条命令
  0x202F 回 0x01 → EBADRQC(56)，与 4.4 hci_core 逻辑一致。

## 4. 裁定（2026-12-15 00:01 实车验证，已确认）

- **用户核心假设成立，已实测证实**：此前三次实验固件均未下载，芯片停在 ROM。
  卡点 = minidriver CC 后的默认 2 字节 read（车端二进制实锤），
  CYW89342 新芯片不产生这 2 字节（加载器自带帮助文本亦如此说明）。
- "Device or resource busy" = 脚本 stty 与 patchram --enable_hci 的
  线纪律/串口占用冲突，**不是芯片初始化失败**。
- **竞争假设（内核 4.4 DLE 矛盾）已排除**：补丁后 0x202F 返回 0x00，
  内核 hci0 初始化成功。此前的 EBADRQC(56) 纯粹是 ROM 态导致。

## 5. 实车验证结果（bt-romfix-er6.sh，00:01:49–00:02:14，25 秒）

脚本：work/bt-romfix-er6.sh，车端 /data/linuxplay/bt-romfix-er6.sh
（md5 505d073c2b15f297fdcde733ce450ee7，与本地一致）。
改动三处：加 `--no2bytes`、去掉 `--enable_hci`、去掉预先 stty。
日志：车端 /data/linuxplay/bt-romfix.log 与 /tmp/prp-romfix.log（5808 行）。

固件下载完整：
- minidriver CC 后**立即**出现首条 `01 4c fc 46 …BRCMcfgS`（不再卡住）
- 记录计数 writing=389 / received=387（382 HCD + reset×2 + minidriver + baudrate + bd_addr）
- **末条 0xFC4E 收到 CC**：`04 0e 04 01 4e fc 00`（last-record-cc=1）
- 芯片身份字符串在记录中出现：`CYW89342B1 37.4MHz Class 1.5 auto sLNA-0108`
- patchram rc=0，自然退出（无 --enable_hci 常驻）

补丁前后对比（同一控制器）：

| 项目 | 复位后 ROM 态（23:12/23:42） | 补丁后（00:02） |
|---|---|---|
| 0x1001 version | 040E0C0101100008**00**10080F000D42 | 040E0C0101100008**A6**10080F000D42 |
| HCI revision | 0x1000 | 0x1000（不变） |
| **LMP/PAL subversion** | **0x0000** | **0x08A6 = 2214**（补丁生效标志） |
| BD_ADDR | AA:AA:AA:AA:AA:AA | **C4:BB:4C:1A:06:BF**（出厂值） |
| LE features DLE | 1 | 1（不变） |
| **0x202F** | **status 0x01 → EBADRQC(56)** | **status 0x00**，TX=251 RX=251 时间=17040µs（FB00 4808 ×2） |
| hci0 | 注册后 up 失败 / 未注册 | **UP RUNNING**，36 命令 0 错误 |

注意：LMP subversion 0x0D42 前后不变（那是 LMP 版本字段），真正变化的是
HCI revision 后的 **0x0000 → 0x08A6**。DLE 特性位 ROM 就声明为 1，
但只有补丁固件才实现 0x202F —— 这正是"能力声明与实现不一致"的根源。

收尾干净：bt.service active、hci0 已消失、无残留 hciattach/patchram 进程、
锁已释放、GPIO=1、配对库未被改写（厂商服务自行刷新时间戳）。

## 6. 后续（内核路线现已可行）

hci0 能 UP RUNNING，说明依赖内核 L2CAP 的 LinuxPlay 桥路线可行，
不必转用户态 btmux。下一步按 er6-build/README-部署.md 走 stack-up，
但需把 bt-up-er6.sh 的初始化替换为本脚本的 patchram 序列
（--no2bytes / 无 --enable_hci / 无预占 stty），否则仍会卡在 ROM 态。
此改动属隔壁 session 开发范围，未擅自修改。