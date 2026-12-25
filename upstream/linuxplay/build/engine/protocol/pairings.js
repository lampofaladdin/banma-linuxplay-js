"use strict";
/**
 * pairings — persistent store of paired controllers (phones).
 *
 * pair-setup saves each controller's long-term Ed25519 public key keyed by its
 * identifier; pair-verify looks it up to authenticate a reconnecting phone.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.savePairing = savePairing;
exports.getPairing = getPairing;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const storage_1 = require("../storage");
const storage_2 = require("../storage");
function dir() {
    return (0, node_path_1.join)(storage_2.app.getPath('userData'), 'cp');
}
function file() {
    return (0, node_path_1.join)(dir(), 'pairings.json');
}
function load() {
    try {
        if ((0, node_fs_1.existsSync)(file()))
            return JSON.parse((0, storage_1.readProtected)(file()).toString('utf8'));
    }
    catch {
        /* start fresh */
    }
    return {};
}
function savePairing(identifier, ltpk) {
    const p = load();
    p[identifier] = ltpk.toString('hex');
    try {
        (0, node_fs_1.mkdirSync)(dir(), { recursive: true });
        (0, storage_1.writeFileAtomic)(file(), JSON.stringify(p), 0o600);
    }
    catch (e) {
        console.warn('[cpPairings] persist failed:', e.message);
    }
}
function getPairing(identifier) {
    const hex = load()[identifier];
    return hex ? Buffer.from(hex, 'hex') : null;
}
