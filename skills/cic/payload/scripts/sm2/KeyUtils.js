/**
 * KeyUtils —— SM2 密钥工具（与 Java KeyUtils 体系互通）
 *
 * 兼容点（实测 bcprov-jdk15on 1.70）：
 * 1. 公钥：X509 SPKI DER Base64 → 用 034200 标记提取 65 字节裸公钥（04+X+Y）
 *    ⚠️ 勿用 lastIndexOf('04')，公钥 Y 坐标内部可能含 04，会取错
 * 2. 私钥：PKCS8 DER Base64 → 按 0420 标记提取 64 位 hex
 *    ⚠️ Java 生成的 PKCS8 可能带公钥（末尾是公钥），slice(-64) 会取错
 */
const sm2 = require('sm-crypto').sm2;

class KeyUtils {
    /** 生成 SM2 密钥对，返回 { privateKey, publicKey }（64 位 hex） */
    static generateSmKey() {
        const kp = sm2.generateKeyPairHex();
        return { privateKey: kp.privateKey, publicKey: kp.publicKey };
    }

    /**
     * 提取 65 字节裸公钥 hex（04 + X + Y）
     * 支持输入：
     *   - 65 字节裸公钥 hex（04 开头 130 位）
     *   - 64 字节裸公钥 hex（X + Y，sm-crypto generateKeyPairHex 原生格式，自动补 04）
     *   - X509 SPKI DER Base64（MFkw...）
     * @param {string} publicKeyInput
     * @returns {string|null} 裸公钥 hex
     */
    static createPublicKey(publicKeyInput) {
        try {
            // 1) 65 字节裸公钥 hex（04 + X + Y）
            if (/^[0-9a-fA-F]{130}$/.test(publicKeyInput)) {
                return publicKeyInput.toLowerCase();
            }
            // 2) 64 字节裸公钥 hex（X + Y，sm-crypto 原生格式）→ 补 04
            if (/^[0-9a-fA-F]{128}$/.test(publicKeyInput)) {
                return '04' + publicKeyInput.toLowerCase();
            }
            const derBuf = Buffer.from(publicKeyInput, 'base64');
            // 3) 已经是裸公钥字节（65 字节 04 开头）
            if (derBuf.length === 65 && derBuf[0] === 0x04) {
                return derBuf.toString('hex');
            }
            // 4) X509 SPKI DER：SEQUENCE{SEQUENCE{alg}, BIT STRING 0x00 + 04XY}
            const hex = derBuf.toString('hex');
            const marker = '034200';
            const idx = hex.indexOf(marker);
            if (idx !== -1 && hex.length - idx - 6 >= 130) {
                return hex.substr(idx + 6, 130);
            }
            // 5) 回退：定位 04 开头的 65 字节
            const li = hex.lastIndexOf('04');
            if (li !== -1 && hex.length - li >= 130) {
                return hex.substr(li, 130);
            }
            return null;
        } catch (e) {
            console.error(e);
            return null;
        }
    }

    /**
     * 提取 64 位私钥 hex（d 值）
     * 支持输入：
     *   - 64 位 hex（sm-crypto generateKeyPairHex 原生格式）
     *   - PKCS8 DER Base64（带或不带公钥）
     * @param {string} privateKeyInput
     * @returns {string|null} 私钥 hex
     */
    static createPrivateKey(privateKeyInput) {
        // 1) 直接是 64 位 hex
        if (/^[0-9a-fA-F]{64}$/.test(privateKeyInput)) {
            return privateKeyInput.toLowerCase();
        }
        try {
            const hex = Buffer.from(privateKeyInput, 'base64').toString('hex');
            if (hex.length === 64) return hex;
            // 按 ASN.1 定位 0420（OCTET STRING 长度 32 = 私钥 d）
            const marker = '0420';
            const idx = hex.indexOf(marker);
            if (idx !== -1 && hex.length - idx - 4 >= 64) {
                const d = hex.substr(idx + 4, 64);
                // 若 DER 嵌入公钥，推导比对确认没有取错
                try {
                    const derivedPub = sm2.getPublicKeyFromPrivateKey(d);
                    const pubIdx = hex.lastIndexOf('04');
                    if (pubIdx !== -1 && hex.length - pubIdx >= 130
                        && derivedPub === hex.substr(pubIdx, 130)) {
                        return d;
                    }
                } catch (e) { /* 无法校验则直接返回 */ }
                return d;
            }
            // 回退：无公钥的 PKCS8，取末尾 32 字节
            if (hex.length >= 64) return hex.slice(-64);
            return null;
        } catch (e) {
            console.error(e);
            return null;
        }
    }
}

module.exports = KeyUtils;
