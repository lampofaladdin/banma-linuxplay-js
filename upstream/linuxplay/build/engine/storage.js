"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.app = exports.dataDir = void 0;
exports.readProtected = readProtected;
exports.writeProtected = writeProtected;
exports.writeFileAtomic = writeFileAtomic;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const node_child_process_1 = require("node:child_process");
const node_crypto_1 = require("node:crypto");
const node_os_1 = require("node:os");
exports.dataDir = process.env.WINPLAY_DATA || (0, node_path_1.join)(process.env.XDG_CONFIG_HOME || (0, node_path_1.join)((0, node_os_1.homedir)(), '.config'), 'LinuxPlay', 'data');
exports.app = { getPath: (_) => exports.dataDir };
function protect(data, decrypt = false) {
    if (process.platform === 'linux') {
        const key = Buffer.from(process.env.LINUXPLAY_STORAGE_KEY || '', 'base64');
        if (key.length !== 32)
            throw new Error('接收端凭据密钥不可用，请通过LinuxPlay启动接收');
        if (decrypt) {
            if (data.length < 32 || data.subarray(0, 4).toString() !== 'LP01')
                throw new Error('凭据格式无效，请在LinuxPlay中重新导入认证文件');
            const cipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', key, data.subarray(4, 16));
            cipher.setAuthTag(data.subarray(16, 32));
            return Buffer.concat([cipher.update(data.subarray(32)), cipher.final()]);
        }
        const iv = (0, node_crypto_1.randomBytes)(12), cipher = (0, node_crypto_1.createCipheriv)('aes-256-gcm', key, iv);
        const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
        return Buffer.concat([Buffer.from('LP01'), iv, cipher.getAuthTag(), encrypted]);
    }
    const helper = process.env.WINPLAY_NATIVE;
    return (0, node_child_process_1.execFileSync)(helper, [decrypt ? 'unprotect' : 'protect'], { input: data, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}
function readProtected(file) { return protect((0, node_fs_1.readFileSync)(file), true); }
function writeProtected(file, bytes) {
    (0, node_fs_1.mkdirSync)((0, node_path_1.dirname)(file), { recursive: true, mode: 0o700 });
    (0, node_fs_1.writeFileSync)(file + '.new', protect(bytes), { mode: 0o600 });
    (0, node_fs_1.renameSync)(file + '.new', file);
}
function writeFileAtomic(file, text, _mode = 0o600) { writeProtected(file, Buffer.from(text)); }
