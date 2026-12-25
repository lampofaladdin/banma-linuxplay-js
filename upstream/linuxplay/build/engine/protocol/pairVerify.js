"use strict";
/**
 * pairVerify — the CarPlay pair-verify responder (accessory/server side).
 *
 * A reconnecting phone proves it holds a controller LTPK stored during
 * pair-setup, using ephemeral X25519 + Ed25519 signatures (HAP pair-verify).
 * On success it yields the ChaCha20-Poly1305 control-channel keys and the
 * accessory switches the connection to encrypted framing. TLV8 over
 * "application/pairing+tlv8".
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PairVerify = void 0;
const crypto_1 = require("./crypto");
const identity_1 = require("./identity");
const pairings_1 = require("./pairings");
const tlv8_1 = require("./tlv8");
const TLV = {
    Identifier: 0x01,
    PublicKey: 0x03,
    EncryptedData: 0x05,
    State: 0x06,
    Error: 0x07,
    Signature: 0x0a
};
const ERR_AUTHENTICATION = 2;
class PairVerify {
    ephPub = null;
    clientEphPub = null;
    shared = null;
    encKey = null;
    _keys = null;
    _verified = false;
    _controllerId = null;
    get verified() {
        return this._verified;
    }
    get controllerId() {
        return this._controllerId;
    }
    get controlKeys() {
        return this._keys;
    }
    /** The pair-verify X25519 shared secret, used to derive per-stream keys. */
    get sharedSecret() {
        return this.shared;
    }
    /** Handle one pair-verify TLV8 request, return the TLV8 response body. */
    handle(body) {
        const tlv = (0, tlv8_1.decodeTlv8)(body);
        const state = tlv.get(TLV.State)?.readUInt8(0);
        try {
            if (state === 1)
                return this.m2(tlv);
            if (state === 3)
                return this.m4(tlv);
        }
        catch (e) {
            console.warn('[pairVerify] error:', e.message);
        }
        return this.err(state ?? 0);
    }
    m2(tlv) {
        const clientEphPub = tlv.get(TLV.PublicKey);
        if (!clientEphPub)
            return this.err(2);
        const eph = (0, crypto_1.x25519Generate)();
        this.ephPub = eph.pubRaw;
        this.clientEphPub = clientEphPub;
        this.shared = (0, crypto_1.x25519Shared)(eph.priv, clientEphPub);
        this.encKey = (0, crypto_1.hkdfSha512)(this.shared, 'Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', 32);
        // Sign ownEphPub || ownPairingId || peerEphPub with the accessory LTSK.
        const id = (0, identity_1.loadOrCreateIdentity)();
        const accId = Buffer.from(id.pairingId, 'utf8');
        const sig = (0, crypto_1.ed25519Sign)(id.privRaw, Buffer.concat([this.ephPub, accId, clientEphPub]));
        const sub = (0, tlv8_1.encodeTlv8)([
            { type: TLV.Identifier, value: accId },
            { type: TLV.Signature, value: sig }
        ]);
        const sealed = (0, crypto_1.chachaSeal)(this.encKey, (0, crypto_1.nonceLabel)('PV-Msg02'), sub);
        console.log('[pairVerify] M1->M2');
        return (0, tlv8_1.encodeTlv8)([
            { type: TLV.State, value: Buffer.from([2]) },
            { type: TLV.PublicKey, value: this.ephPub },
            { type: TLV.EncryptedData, value: sealed }
        ]);
    }
    m4(tlv) {
        const enc = tlv.get(TLV.EncryptedData);
        if (!this.encKey || !this.shared || !this.ephPub || !this.clientEphPub || !enc)
            return this.err(4);
        const sub = (0, tlv8_1.decodeTlv8)((0, crypto_1.chachaOpen)(this.encKey, (0, crypto_1.nonceLabel)('PV-Msg03'), enc));
        const ctrlId = sub.get(TLV.Identifier);
        const ctrlSig = sub.get(TLV.Signature);
        if (!ctrlId || !ctrlSig)
            return this.err(4);
        const ctrlLtpk = (0, pairings_1.getPairing)(ctrlId.toString('utf8'));
        if (!ctrlLtpk) {
            console.warn(`[pairVerify] unknown controller ${ctrlId.toString('utf8')}`);
            return this.err(4);
        }
        // Controller signed peerEphPub(ours) || ownPairingId || ownEphPub(theirs).
        const sigData = Buffer.concat([this.clientEphPub, ctrlId, this.ephPub]);
        if (!(0, crypto_1.ed25519Verify)(ctrlLtpk, sigData, ctrlSig)) {
            console.warn('[pairVerify] controller signature invalid');
            return this.err(4);
        }
        // Control-channel keys. Key names are from the controller's view, so the
        // accessory reads with the controller's WRITE key and writes with its READ key.
        this._keys = {
            readKey: (0, crypto_1.hkdfSha512)(this.shared, 'Control-Salt', 'Control-Write-Encryption-Key', 32),
            writeKey: (0, crypto_1.hkdfSha512)(this.shared, 'Control-Salt', 'Control-Read-Encryption-Key', 32)
        };
        this._verified = true;
        this._controllerId = ctrlId.toString('utf8');
        console.log(`[pairVerify] M3->M4 verified (controller ${this._controllerId})`);
        return (0, tlv8_1.encodeTlv8)([{ type: TLV.State, value: Buffer.from([4]) }]);
    }
    err(state) {
        return (0, tlv8_1.encodeTlv8)([
            { type: TLV.State, value: Buffer.from([state]) },
            { type: TLV.Error, value: Buffer.from([ERR_AUTHENTICATION]) }
        ]);
    }
}
exports.PairVerify = PairVerify;
