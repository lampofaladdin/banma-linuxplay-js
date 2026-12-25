"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.audioReceiverLastActivityNs = audioReceiverLastActivityNs;
exports.reportAudioTransport = reportAudioTransport;
exports.decryptAudio = decryptAudio;
exports.openAudioReceiver = openAudioReceiver;
exports.setAudioReceiverActive = setAudioReceiverActive;
exports.setAudioReceiverVolume = setAudioReceiverVolume;
exports.closeAudioReceiver = closeAudioReceiver;
exports.openMicUplink = openMicUplink;
exports.micPacket = micPacket;
exports.closeMicUplink = closeMicUplink;
exports.closeMedia = closeMedia;
// Windows audio transport; decoding/capture runs in the Chromium WebCodecs
// renderer and uses Windows' default or selected endpoint. Wire format follows
// MacPlay's livi-gst-video/rust/audio and rust/mic implementations.
const node_dgram_1 = __importDefault(require("node:dgram"));
const crypto_1 = require("./protocol/crypto");
const send = (data) => { if (process.connected)
    process.send?.(data); };
let nextId = 1;
const receivers = new Map();
function audioReceiverLastActivityNs(id) { return receivers.get(id)?.lastAuthenticatedNs || 0n; }
const transportStats = new Map();
function reportAudioTransport() { for (const [id, stats] of transportStats)
    send({ type: 'diagnostic', status: '音频网络接收统计', detail: JSON.stringify({ stream: id, ...stats, lastPacketAt: undefined, silenceMs: stats.lastPacketAt ? Date.now() - stats.lastPacketAt : undefined, active: receivers.get(id)?.active }) }); }
const microphones = new Map();
async function bind(s) { return new Promise((resolve, reject) => { s.once('error', reject); s.bind({ port: 0, address: '::' }, () => { s.off('error', reject); s.on('error', () => send({ type: 'status', status: '音频网络端口错误' })); resolve(s.address().port); }); }); }
function decryptAudio(key, b) { if (b.length < 36)
    throw new Error('音频包太短'); const nonce = Buffer.alloc(12); b.subarray(-8).copy(nonce, 4); return (0, crypto_1.chachaOpen)(key, nonce, b.subarray(12, -8), b.subarray(4, 12)); }
async function openAudioReceiver(key, o, started) {
    const id = nextId++, data = node_dgram_1.default.createSocket('udp6'), control = node_dgram_1.default.createSocket('udp6');
    let dataPort, controlPort;
    try {
        [dataPort, controlPort] = await Promise.all([bind(data), bind(control)]);
    }
    catch (e) {
        try {
            data.close();
        }
        catch { }
        try {
            control.close();
        }
        catch { }
        throw e;
    }
    const r = { data, control, active: false, started: false, volume: 1, lastAuthenticatedNs: 0n };
    receivers.set(id, r);
    const stats = { packets: 0, bytes: 0, decryptErrors: 0, forwarded: 0, lastPacketAt: 0 };
    transportStats.set(id, stats);
    send({ type: 'audio-config', id, opts: o });
    send({ type: 'diagnostic', status: '连接诊断：音频UDP端口就绪', detail: JSON.stringify({ stream: id, dataPort, controlPort }) });
    // Keep the callback with its receiver. An unrelated TCP connection must not
    // replace the established session's media-clock and microphone owner.
    data.on('message', b => { if (receivers.get(id) !== r)
        return; stats.packets++; stats.bytes += b.length; stats.lastPacketAt = Date.now(); let raw; try {
        raw = decryptAudio(key, b);
    }
    catch {
        stats.decryptErrors++;
        return;
    } r.lastAuthenticatedNs = process.hrtime.bigint(); if (!r.started) {
        r.started = true;
        send({ type: 'diagnostic', status: '连接诊断：音频首包解密成功', detail: JSON.stringify({ stream: id, packetBytes: b.length }) });
        started?.(id, b.readUInt32BE(4));
    } if (r.active) {
        stats.forwarded++;
        send({ type: 'audio', id, sample: b.readUInt32BE(4), sequence: b.readUInt16BE(2), data: raw });
    } });
    return { streamId: id, dataPort, controlPort };
}
function setAudioReceiverActive(id, active) { const r = receivers.get(id); if (r)
    r.active = active; send({ type: 'audio-active', id, active }); }
function setAudioReceiverVolume(id, level, _ms) { const r = receivers.get(id); if (r)
    r.volume = level; send({ type: 'audio-volume', id, level }); }
function closeAudioReceiver(id) { const r = receivers.get(id); if (r) {
    const stats = transportStats.get(id);
    send({ type: 'diagnostic', status: '连接诊断：音频通道关闭', detail: JSON.stringify({ stream: id, ...stats, lastPacketAt: undefined }) });
    transportStats.delete(id);
    r.data.close();
    r.control.close();
    receivers.delete(id);
} send({ type: 'audio-close', id }); }
function openMicUplink(key, o) { const id = nextId++; const socket = node_dgram_1.default.createSocket(o.phone.includes(':') ? 'udp6' : 'udp4'); socket.on('error', () => send({ type: 'status', status: '麦克风网络发送失败' })); microphones.set(id, { socket, key, opts: o, seq: 0, timestamp: 0, nonce: 0n }); send({ type: 'mic-open', id, opts: o }); return id; }
function micPacket(id, data, samples) { const m = microphones.get(id); if (!m || data.length > 65500 || !Number.isInteger(samples) || samples <= 0 || samples > 9600)
    return; const h = Buffer.alloc(12); h[0] = 128; h[1] = m.opts.payloadType & 127; h.writeUInt16BE(m.seq); h.writeUInt32BE(m.timestamp, 4); const nonce = (0, crypto_1.nonce64)(m.nonce++); const sealed = (0, crypto_1.chachaSeal)(m.key, nonce, data, h.subarray(4)); const packet = Buffer.concat([h, sealed, nonce.subarray(4)]); m.socket.send(packet, m.opts.port, m.opts.phone); m.seq = (m.seq + 1) & 65535; m.timestamp = (m.timestamp + samples) >>> 0; }
function closeMicUplink(id) { const m = microphones.get(id); if (m) {
    m.socket.close();
    microphones.delete(id);
} send({ type: 'mic-close', id }); }
function closeMedia() { for (const id of [...receivers.keys()])
    closeAudioReceiver(id); for (const id of [...microphones.keys()])
    closeMicUplink(id); }
