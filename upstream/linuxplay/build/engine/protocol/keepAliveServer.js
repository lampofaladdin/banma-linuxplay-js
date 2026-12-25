"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.KeepAliveServer = void 0;
const node_dgram_1 = __importDefault(require("node:dgram"));
class KeepAliveServer {
    peerHost;
    _sock = null;
    _lastActivityNs = 0n;
    constructor(peerHost = '') {
        this.peerHost = peerHost;
    }
    get lastActivityNs() { return this._lastActivityNs; }
    listen() {
        return new Promise((resolve, reject) => {
            const sock = node_dgram_1.default.createSocket({ type: 'udp6', ipv6Only: false });
            sock.on('error', reject);
            sock.on('message', (_message, peer) => {
                const normal = (host) => host.split('%')[0].toLowerCase().replace(/^::ffff:/, '');
                if (this.peerHost && normal(peer.address) === normal(this.peerHost))
                    this._lastActivityNs = process.hrtime.bigint();
            });
            sock.bind(0, '::', () => {
                this._sock = sock;
                resolve(sock.address().port);
            });
        });
    }
    stop() {
        this._sock?.close();
        this._sock = null;
    }
}
exports.KeepAliveServer = KeepAliveServer;
