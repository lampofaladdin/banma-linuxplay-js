"use strict";
/**
 * controlCipher — ChaCha20-Poly1305 framing for the CarPlay control channel.
 *
 * After pair-verify, every RTSP message on TCP :7000 travels as one or more
 * frames: [2B length LE (ciphertext only)][ciphertext][16B tag]. The 2-byte
 * length header is the AEAD associated data. The nonce is a per-direction
 * 8-byte little-endian counter that increments after each frame. Read and write
 * use separate keys.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ControlCipher = void 0;
const crypto_1 = require("./crypto");
const MAX_PAYLOAD = 0x4000; // 16384
class ControlCipher {
    readKey;
    writeKey;
    readCtr = 0n;
    writeCtr = 0n;
    constructor(readKey, writeKey) {
        this.readKey = readKey;
        this.writeKey = writeKey;
    }
    /** Decrypt as many whole frames as `buf` holds; return plaintext + leftover. */
    decrypt(buf) {
        const out = [];
        let off = 0;
        while (buf.length - off >= 2) {
            const len = buf.readUInt16LE(off);
            if (len > MAX_PAYLOAD)
                throw new Error('Control cipher frame exceeds maximum size');
            const frameEnd = off + 2 + len + 16;
            if (buf.length < frameEnd)
                break;
            const aad = buf.subarray(off, off + 2);
            const ctAndTag = buf.subarray(off + 2, frameEnd);
            out.push((0, crypto_1.chachaOpen)(this.readKey, (0, crypto_1.nonce64)(this.readCtr), ctAndTag, aad));
            this.readCtr++;
            off = frameEnd;
        }
        return { data: Buffer.concat(out), rest: buf.subarray(off) };
    }
    /** Frame and encrypt one plaintext message, splitting at the 16 KiB limit. */
    encrypt(plain) {
        const out = [];
        let i = 0;
        do {
            const chunk = plain.subarray(i, i + MAX_PAYLOAD);
            const header = Buffer.alloc(2);
            header.writeUInt16LE(chunk.length, 0);
            out.push(header, (0, crypto_1.chachaSeal)(this.writeKey, (0, crypto_1.nonce64)(this.writeCtr), chunk, header));
            this.writeCtr++;
            i += MAX_PAYLOAD;
        } while (i < plain.length);
        return Buffer.concat(out);
    }
}
exports.ControlCipher = ControlCipher;
