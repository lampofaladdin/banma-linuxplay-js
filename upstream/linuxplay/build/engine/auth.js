"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LocalSigner = void 0;
exports.validateAuthentication = validateAuthentication;
const node_crypto_1 = require("node:crypto");
const node_path_1 = require("node:path");
const node_fs_1 = require("node:fs");
const p256_1 = require("@noble/curves/p256");
const storage_1 = require("./storage");
function validateAuthentication(keyDer, certDer) {
    const key = (0, node_crypto_1.createPrivateKey)({ key: keyDer, format: 'der', type: 'pkcs8' });
    const jwk = key.export({ format: 'jwk' });
    if (jwk.crv !== 'P-256' || !jwk.d)
        throw new Error('认证私钥必须是PKCS#8 DER格式的P-256密钥');
    const pub = (0, node_crypto_1.createPublicKey)(key).export({ format: 'der', type: 'spki' });
    let found = false;
    function visit(bytes, depth = 0) {
        if (depth > 16)
            return;
        for (let i = 0; i + 2 <= bytes.length;) {
            const tag = bytes[i], first = bytes[i + 1];
            let n = first, h = 2;
            if (first & 128) {
                const k = first & 127;
                if (k === 0 || k > 4 || i + 2 + k > bytes.length)
                    return;
                n = 0;
                for (let j = 0; j < k; j++)
                    n = n * 256 + bytes[i + 2 + j];
                h += k;
            }
            if (i + h + n > bytes.length)
                return;
            const item = bytes.subarray(i, i + h + n);
            if (tag === 48) {
                try {
                    const cert = new node_crypto_1.X509Certificate(item);
                    if (cert.publicKey.export({ format: 'der', type: 'spki' }).equals(pub))
                        found = true;
                }
                catch {
                    visit(item.subarray(h), depth + 1);
                }
            }
            else if (tag & 32)
                visit(item.subarray(h), depth + 1);
            i += h + n;
        }
    }
    visit(certDer);
    if (!found)
        throw new Error('P7B中没有找到与私钥匹配的X.509证书；不导入不匹配的材料');
    return Buffer.from(jwk.d, 'base64url');
}
class LocalSigner {
    key;
    cert;
    constructor(dir) {
        const keyFile = (0, node_path_1.join)(dir, 'identity.pk8.dpapi'), certFile = (0, node_path_1.join)(dir, 'certificate.p7b.dpapi');
        let key;
        if ((0, node_fs_1.existsSync)(keyFile) || (0, node_fs_1.existsSync)(certFile)) {
            if (!(0, node_fs_1.existsSync)(keyFile) || !(0, node_fs_1.existsSync)(certFile))
                throw new Error('本机认证文件不完整，请重新导入配套文件');
            key = (0, storage_1.readProtected)(keyFile);
            this.cert = (0, storage_1.readProtected)(certFile);
        }
        else {
            const bundled = (0, node_path_1.join)(process.env.WINPLAY_RESOURCES, 'authentication');
            key = (0, node_fs_1.readFileSync)((0, node_path_1.join)(bundled, 'identity.pk8'));
            this.cert = (0, node_fs_1.readFileSync)((0, node_path_1.join)(bundled, 'certificate.p7b'));
        }
        this.key = validateAuthentication(key, this.cert);
    }
    async certificate() { return this.cert; }
    async protocolMajor() { return 3; }
    async sign(digest) { if (digest.length !== 32)
        throw new Error('MFi3签名摘要长度错误'); return Buffer.from(p256_1.p256.sign(digest, this.key, { prehash: false, lowS: false }).toCompactRawBytes()); }
}
exports.LocalSigner = LocalSigner;
