"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.VideoFrameGate = void 0;
// Compressed P-frames must reach the decoder in order. Normal pressure pauses
// TCP parsing instead of discarding references; exceptional loss gates to IDR.
class VideoFrameGate {
    options;
    generation = 0;
    sequence = 0;
    lengthSize = 4;
    waitingKeyframe = true;
    resetReason;
    paused = false;
    pending = new Map();
    pendingBytes = 0;
    lastRequest = -Infinity;
    now;
    limit;
    maxBytes;
    stallMs;
    receivedFrames = 0;
    receivedBytes = 0;
    sentFrames = 0;
    droppedFrames = 0;
    backpressurePauses = 0;
    recoveries = 0;
    maxInFlight = 0;
    maxInFlightBytes = 0;
    decoderQueueSize = 0;
    constructor(options) {
        this.options = options;
        this.now = options.now || Date.now;
        this.limit = options.limit || 16;
        this.maxBytes = options.maxBytes || 2 * 1024 * 1024;
        this.stallMs = options.stallMs || 2000;
    }
    configure(description) {
        this.generation++;
        this.pending.clear();
        this.pendingBytes = 0;
        this.waitingKeyframe = true;
        this.resetReason = undefined;
        this.lengthSize = description.length >= 5 ? (description[4] & 3) + 1 : 4;
        this.setPaused(false);
        return this.generation;
    }
    key(data) {
        for (let offset = 0; offset + this.lengthSize <= data.length;) {
            let size = 0;
            for (let i = 0; i < this.lengthSize; i++)
                size = size * 256 + data[offset + i];
            offset += this.lengthSize;
            if (size < 1 || offset + size > data.length)
                return false;
            if ((data[offset] & 31) === 5)
                return true;
            offset += size;
        }
        return false;
    }
    request() { const now = this.now(); if (now - this.lastRequest >= 900) {
        this.lastRequest = now;
        this.options.requestKey();
    } }
    setPaused(value) {
        if (this.paused === value)
            return;
        this.paused = value;
        if (value)
            this.backpressurePauses++;
        this.options.pause(value);
    }
    push(data, timestamp) {
        this.receivedFrames++;
        this.receivedBytes += data.length;
        const key = this.key(data);
        if (this.pending.size >= this.limit || this.pendingBytes >= this.maxBytes)
            this.recover();
        if (this.waitingKeyframe && !key) {
            this.droppedFrames++;
            this.request();
            return;
        }
        this.waitingKeyframe = false;
        const frameId = ++this.sequence, frame = { data, timestamp, frameId, generation: this.generation, ...(this.resetReason ? { reset: true, resetReason: this.resetReason } : {}) };
        this.resetReason = undefined;
        this.pending.set(frameId, { at: this.now(), bytes: data.length });
        this.pendingBytes += data.length;
        this.sentFrames++;
        this.maxInFlight = Math.max(this.maxInFlight, this.pending.size);
        this.maxInFlightBytes = Math.max(this.maxInFlightBytes, this.pendingBytes);
        // Mark pressure before forwarding; any synchronous ACK may safely release it.
        if (this.pending.size >= this.limit || this.pendingBytes >= this.maxBytes)
            this.setPaused(true);
        this.options.send(frame);
    }
    ack(message) {
        if (message.generation !== this.generation || !Number.isInteger(message.frameId) || !this.pending.has(message.frameId))
            return;
        const pending = this.pending.get(message.frameId);
        this.pending.delete(message.frameId);
        this.pendingBytes -= pending.bytes;
        if (Number.isInteger(message.decoderQueueSize) && message.decoderQueueSize >= 0)
            this.decoderQueueSize = message.decoderQueueSize;
        if (this.paused && this.pending.size <= Math.floor(this.limit / 2) && this.pendingBytes <= this.maxBytes / 2)
            this.setPaused(false);
    }
    recover(reason = 'transport-overflow') {
        this.generation++;
        this.pending.clear();
        this.pendingBytes = 0;
        this.waitingKeyframe = true;
        this.resetReason = reason;
        this.recoveries++;
        this.request();
        this.setPaused(false);
    }
    tick() {
        const oldest = this.pending.values().next().value;
        if (oldest !== undefined && this.now() - oldest.at >= this.stallMs)
            this.recover('decoder-stall');
        if (this.waitingKeyframe)
            this.request();
    }
    close() { this.pending.clear(); this.pendingBytes = 0; this.waitingKeyframe = false; this.setPaused(false); }
    diagnostics() { return { receivedFrames: this.receivedFrames, receivedBytes: this.receivedBytes, sentFrames: this.sentFrames, droppedFrames: this.droppedFrames, backpressurePauses: this.backpressurePauses, recoveries: this.recoveries, maxInFlight: this.maxInFlight, maxInFlightBytes: this.maxInFlightBytes, inFlight: this.pending.size, inFlightBytes: this.pendingBytes, decoderQueueSize: this.decoderQueueSize, waitingKeyframe: this.waitingKeyframe, paused: this.paused }; }
}
exports.VideoFrameGate = VideoFrameGate;
