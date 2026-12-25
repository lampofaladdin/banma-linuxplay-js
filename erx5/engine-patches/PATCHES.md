# CarPlay 引擎最小补丁说明（必看）

> 修改前请先备份原文件到 `/data/erx5-backup/`，改完务必用 `sh /data/carplay/node.sh --check <file>` 校验。

## 1. `/data/carplay/app/build/engine/media.js`（修复麦克风无声）

在 `micPacket()` 函数中，原代码漏写了 `offset = 2`，导致 `m.seq` 覆盖了 RTP 版本号 `h[0]=0x80` 和负载类型 `h[1]=100`，iPhone 会丢弃所有麦克风包：

```diff
- h.writeUInt16BE(m.seq);
+ h.writeUInt16BE(m.seq, 2);
```

## 2. `/data/carplay/app/build/engine/run.js`（支持方向盘接听/挂断键）

在 `msg.command === 'media'` 转发逻辑后补上 2 行 `telephony` 转发：

```js
if (msg.command === 'telephony' && Number.isInteger(msg.index) && msg.index >= 1 && msg.index <= 17)
    active?.sendTelephony(msg.index);
```

其中 `hid.js` 真实定义：`index=1` 为 `Hook Switch`（接听），`index=3` 为 `Drop`（挂断）。
