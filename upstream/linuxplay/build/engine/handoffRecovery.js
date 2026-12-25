"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.HandoffRecovery = void 0;
/** One bounded recovery before iPhone opens its CarPlay control connection. */
class HandoffRecovery {
    options;
    clock;
    started = false;
    finished = false;
    timers = new Set();
    constructor(options, clock = { setTimeout, clearTimeout }) {
        this.options = options;
        this.clock = clock;
    }
    negotiationStarted() {
        if (this.started || this.finished)
            return;
        this.started = true;
        const alternateHost = this.options.alternateHost?.trim();
        if (alternateHost)
            this.schedule(12000, () => this.options.onFallback(alternateHost));
        if (this.options.onWait)
            this.schedule(20000, () => this.options.onWait());
    }
    schedule(delay, action) {
        const timer = this.clock.setTimeout(() => {
            this.timers.delete(timer);
            if (!this.finished)
                action();
        }, delay);
        this.timers.add(timer);
        timer.unref?.();
    }
    networkConnected() { this.cancel(); }
    cancel() {
        if (this.finished)
            return;
        this.finished = true;
        for (const timer of this.timers)
            this.clock.clearTimeout(timer);
        this.timers.clear();
    }
}
exports.HandoffRecovery = HandoffRecovery;
