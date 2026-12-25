"use strict";
/**
 * crypto — primitives for the CarPlay Wi-Fi handshake, over node:crypto.
 *
 * Curve25519 (X25519) ECDH, Ed25519 identity sign/verify, HKDF-SHA512 and
 * ChaCha20-Poly1305 AEAD. Node's KeyObjects wrap raw keys in DER, so this also
 * provides raw<->KeyObject helpers since the wire uses bare 32-byte keys.
 *
 * The Windows port runs in bundled Node.js with OpenSSL, separate from Electron's
 * BoringSSL runtime, so ChaCha20-Poly1305 uses node:crypto directly.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.x25519Generate = x25519Generate;
exports.x25519Shared = x25519Shared;
exports.x25519PrivFromRaw = x25519PrivFromRaw;
exports.ed25519Generate = ed25519Generate;
exports.ed25519Sign = ed25519Sign;
exports.ed25519Verify = ed25519Verify;
exports.hkdfSha512 = hkdfSha512;
exports.chachaSeal = chachaSeal;
exports.chachaOpen = chachaOpen;
exports.nonce64 = nonce64;
exports.nonceLabel = nonceLabel;
exports.sha1 = sha1;
exports.sha256 = sha256;
exports.aesCtr128 = aesCtr128;
const node_crypto_1 = require("node:crypto");
// DER wrappers for bare 32-byte X25519/Ed25519 keys.
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
function rawPub(key) {
    return key.export({ type: 'spki', format: 'der' }).subarray(-32);
}
function x25519PubFromRaw(raw) {
    return (0, node_crypto_1.createPublicKey)({ key: Buffer.concat([X25519_SPKI, raw]), format: 'der', type: 'spki' });
}
function x25519PrivFromRaw(raw) {
    return (0, node_crypto_1.createPrivateKey)({ key: Buffer.concat([X25519_PKCS8, raw]), format: 'der', type: 'pkcs8' });
}
function ed25519PubFromRaw(raw) {
    return (0, node_crypto_1.createPublicKey)({ key: Buffer.concat([ED25519_SPKI, raw]), format: 'der', type: 'spki' });
}
function ed25519PrivFromRaw(raw) {
    return (0, node_crypto_1.createPrivateKey)({
        key: Buffer.concat([ED25519_PKCS8, raw]),
        format: 'der',
        type: 'pkcs8'
    });
}
function x25519Generate() {
    const { privateKey, publicKey } = (0, node_crypto_1.generateKeyPairSync)('x25519');
    return { priv: privateKey, pubRaw: rawPub(publicKey) };
}
/** ECDH shared secret against a peer's bare 32-byte public key. */
function x25519Shared(priv, peerPubRaw) {
    return (0, node_crypto_1.diffieHellman)({ privateKey: priv, publicKey: x25519PubFromRaw(peerPubRaw) });
}
function ed25519Generate() {
    const { privateKey, publicKey } = (0, node_crypto_1.generateKeyPairSync)('ed25519');
    const privRaw = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
    return { privRaw, pubRaw: rawPub(publicKey) };
}
function ed25519Sign(privRaw, data) {
    return (0, node_crypto_1.sign)(null, data, ed25519PrivFromRaw(privRaw));
}
function ed25519Verify(pubRaw, data, sig) {
    try {
        return (0, node_crypto_1.verify)(null, data, ed25519PubFromRaw(pubRaw), sig);
    }
    catch {
        return false;
    }
}
// ── HKDF-SHA512 ─────────────────────────────────────────────────────────────
function hkdfSha512(ikm, salt, info, length = 32) {
    const out = (0, node_crypto_1.hkdfSync)('sha512', ikm, typeof salt === 'string' ? Buffer.from(salt) : salt, typeof info === 'string' ? Buffer.from(info) : info, length);
    return Buffer.from(out);
}
// ── ChaCha20-Poly1305 AEAD ──────────────────────────────────────────────────
/** Seal: returns ciphertext concatenated with the 16-byte auth tag. */
function chachaSeal(key, nonce, plaintext, aad) {
    const c = (0, node_crypto_1.createCipheriv)('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    if (aad)
        c.setAAD(aad, { plaintextLength: plaintext.length });
    return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
}
/** Open: input is ciphertext concatenated with the 16-byte tag. Throws on auth failure. */
function chachaOpen(key, nonce, data, aad) {
    const c = (0, node_crypto_1.createDecipheriv)('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    if (aad)
        c.setAAD(aad, { plaintextLength: data.length - 16 });
    c.setAuthTag(data.subarray(-16));
    return Buffer.concat([c.update(data.subarray(0, -16)), c.final()]);
}
/** 12-byte nonce: 4 zero bytes + an 8-byte little-endian counter (AirPlay style). */
function nonce64(counter) {
    const n = Buffer.alloc(12);
    n.writeBigUInt64LE(counter, 4);
    return n;
}
/** 12-byte nonce from an 8-byte ASCII label right-aligned (HomeKit pairing style, e.g. "PV-Msg02"). */
function nonceLabel(label) {
    const n = Buffer.alloc(12);
    Buffer.from(label, 'ascii').copy(n, 4);
    return n;
}
// ── SHA + AES-CTR (MFiSAP /auth-setup) ──────────────────────────────────────
function sha1(...parts) {
    const h = (0, node_crypto_1.createHash)('sha1');
    for (const p of parts)
        h.update(p);
    return h.digest();
}
function sha256(...parts) {
    const h = (0, node_crypto_1.createHash)('sha256');
    for (const p of parts)
        h.update(p);
    return h.digest();
}
/** AES-128 in counter mode (MFiSAP signature encryption). */
function aesCtr128(key, iv, data) {
    const c = (0, node_crypto_1.createCipheriv)('aes-128-ctr', key, iv);
    return Buffer.concat([c.update(data), c.final()]);
}
