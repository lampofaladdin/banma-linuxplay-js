"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.setIapRelayFactory = setIapRelayFactory;
exports.openIapRelay = openIapRelay;
let factory;
function setIapRelayFactory(value) { factory = value; }
function openIapRelay() {
    if (!factory)
        throw new Error('iAP2链路尚未建立');
    return factory();
}
