"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
// Developer-only synthetic screen transport fixture. No phone credentials.
const node_net_1 = __importDefault(require("node:net"));
const node_crypto_1 = require("node:crypto");
const screenStream_1 = require("./protocol/screenStream");
const crypto_1 = require("./protocol/crypto");
const send = (m) => process.send?.(m);
console.log = () => { };
console.warn = () => { };
let stream, socket, interval, counter = 0n, frames, index = 0;
process.on('message', async (m) => {
    if (m.command === 'fixture') {
        const key = (0, node_crypto_1.randomBytes)(32);
        stream = new screenStream_1.ScreenStream(key);
        stream.on('config', data => send({ type: 'video-config', data, width: 1280, height: 720 }));
        stream.on('frame', data => send({ type: 'video-frame', data, timestamp: Number(process.hrtime.bigint() / 1000n) }));
        const port = await stream.listen();
        socket = node_net_1.default.connect({ port, host: '127.0.0.1' });
        await new Promise(resolve => socket.once('connect', resolve));
        const config = Buffer.from(m.config), h = Buffer.alloc(128);
        h.writeUInt32LE(config.length);
        h[4] = 1;
        socket.write(Buffer.concat([h, config]));
        frames = m.frames;
        const write = () => { const payload = Buffer.from(frames[index++ % frames.length]), head = Buffer.alloc(128); head.writeUInt32LE(payload.length + 16); socket.write(Buffer.concat([head, (0, crypto_1.chachaSeal)(key, (0, crypto_1.nonce64)(counter++), payload, head)])); };
        write();
        interval = setInterval(write, 1000 / 30);
    }
    if (m.command === 'reconfigure') {
        const config = Buffer.from(m.config), h = Buffer.alloc(128);
        h.writeUInt32LE(config.length);
        h[4] = 1;
        frames = m.frames;
        index = 0;
        socket.write(Buffer.concat([h, config]));
    }
    if (m.command === 'stop') {
        clearInterval(interval);
        stream?.stop();
        socket?.destroy();
        send({ type: 'stopped' });
        setTimeout(() => process.exit(0), 100);
    }
});
process.on('disconnect', () => process.exit(0));
