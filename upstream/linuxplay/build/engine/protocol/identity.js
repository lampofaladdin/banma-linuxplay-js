"use strict";
/**
 * identity — the accessory's persistent CarPlay/AirPlay-2 identity.
 *
 * A long-term Ed25519 key pair plus a stable pairing identifier. The public key
 * (hex) is advertised as the `pk` TXT record and the pairing id as `pi`; the
 * private key signs the pair-verify proof. Persisted in userData so the phone
 * stays paired across restarts.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadOrCreateIdentity = loadOrCreateIdentity;
exports.accessoryDeviceId = accessoryDeviceId;
const node_crypto_1 = require("node:crypto");
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const storage_1 = require("../storage");
const storage_2 = require("../storage");
const crypto_1 = require("./crypto");
let cached = null;
function identityFile() {
    return (0, node_path_1.join)(storage_2.app.getPath('userData'), 'cp', 'winplay-v1', 'identity.json');
}
function loadOrCreateIdentity() {
    if (cached)
        return cached;
    const file = identityFile();
    try {
        if ((0, node_fs_1.existsSync)(file)) {
            const j = JSON.parse((0, storage_1.readProtected)(file).toString('utf8'));
            const privRaw = Buffer.from(j.priv, 'hex');
            const pubRaw = Buffer.from(j.pub, 'hex');
            cached = { privRaw, pubRaw, pairingId: j.pi, pkHex: pubRaw.toString('hex') };
            return cached;
        }
    }
    catch {
        /* fall through and regenerate */
    }
    const kp = (0, crypto_1.ed25519Generate)();
    const pairingId = (0, node_crypto_1.randomUUID)();
    try {
        (0, node_fs_1.mkdirSync)((0, node_path_1.join)(storage_2.app.getPath('userData'), 'cp', 'winplay-v1'), { recursive: true });
        (0, storage_1.writeFileAtomic)(file, JSON.stringify({
            priv: kp.privRaw.toString('hex'),
            pub: kp.pubRaw.toString('hex'),
            pi: pairingId
        }), 0o600);
    }
    catch (e) {
        console.warn('[cpIdentity] could not persist identity:', e.message);
    }
    cached = {
        privRaw: kp.privRaw,
        pubRaw: kp.pubRaw,
        pairingId,
        pkHex: kp.pubRaw.toString('hex')
    };
    return cached;
}
/** Stable, locally administered accessory address, independent of network interfaces. */
function accessoryDeviceId(publicKey) {
    if (publicKey.length !== 32)
        throw new Error('Invalid accessory public key');
    return [2, ...publicKey.subarray(0, 5)].map(v => v.toString(16).padStart(2, '0')).join(':').toUpperCase();
}
