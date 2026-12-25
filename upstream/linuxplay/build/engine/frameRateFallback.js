"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.FrameRateFallback = void 0;
/** Retry only after the authenticated accessory has asked iPhone to start CarPlay. */
class FrameRateFallback {
    fps;
    retry;
    delayMs;
    timer;
    armed = false;
    finished = false;
    constructor(fps, retry, delayMs = 20000) {
        this.fps = fps;
        this.retry = retry;
        this.delayMs = delayMs;
    }
    negotiationStarted() {
        if (this.finished || this.armed || ![90, 120].includes(this.fps))
            return;
        this.armed = true;
        this.timer = setTimeout(() => this.failed(), this.delayMs);
    }
    failed() {
        if (!this.armed || this.finished)
            return;
        this.cancel();
        this.retry(this.fps === 120 ? 90 : 60);
    }
    videoStarted() { this.cancel(); }
    cancel() { this.finished = true; this.armed = false; if (this.timer)
        clearTimeout(this.timer); this.timer = undefined; }
}
exports.FrameRateFallback = FrameRateFallback;
