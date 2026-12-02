/**
 * Sm2Util —— SM2 加解密 + 签名验签（与 Java BouncyCastle 互通）
 *
 * 兼容点（实测 bcprov-jdk15on 1.70 + sm-crypto）：
 * 1. 加密：C1C2C3 排列（cipherMode=0）+ 补 04 前缀 → 输出与 Java new SM2Engine() 完全一致
 * 2. 解密：自动去 04 前缀 + 自动尝试 C1C2C3 / C1C3C2 两种排列
 * 3. 签名/验签：hash:true（SM3 摘要）+ der:true（DER 编码），与 Java SM3withSM2 一致
 */
const sm2 = require('sm-crypto').sm2;
const KeyUtils = require('./KeyUtils');

class Sm2Util {
    /**
     * SM2 加密（公钥为 X509 SPKI Base64 或裸公钥 hex）
     * 输出：Base64 密文（04 + X + Y + C2 + C3，与 Java BC 同格式）
     * @param {string} data 明文
     * @param {string} publicKeyBase64 公钥
     * @returns {string|null} Base64 密文
     */
    static encrypt(data, publicKeyBase64) {
        const publicKey = KeyUtils.createPublicKey(publicKeyBase64);
        if (!publicKey) return null;
        // sm-crypto 输出 X+Y+C2+C3（无 04）；Java curve.decodePoint 需要 04 前缀 → 必须补
        const cipherHex = '04' + sm2.doEncrypt(data, publicKey, 0); // 0 = C1C2C3
        return Buffer.from(cipherHex, 'hex').toString('base64');
    }

    /**
     * SM2 解密（私钥为 PKCS8 Base64 或 64 位 hex）
     * 输入：Base64 密文（支持带 04 前缀的 Java BC 格式 / sm-crypto 原生格式）
     * @param {string} encodeDataBase64 Base64 密文
     * @param {string} privateKeyBase64 私钥
     * @returns {string|null} 明文
     */
    static decrypt(encodeDataBase64, privateKeyBase64) {
        if (!encodeDataBase64) return null;
        const privateKey = KeyUtils.createPrivateKey(privateKeyBase64);
        if (!privateKey) return null;
        const cipherHex = Buffer.from(encodeDataBase64, 'base64').toString('hex');
        return Sm2Util.tryDecrypt(cipherHex, privateKey);
    }

    /**
     * 跨语言解密核心：去 04 前缀，先试 C1C2C3(0) 再试 C1C3C2(1)
     */
    static tryDecrypt(cipherHex, privateKey) {
        const candidates = cipherHex.startsWith('04')
            ? [cipherHex.slice(2), cipherHex]
            : [cipherHex];
        for (const hex of candidates) {
            for (const mode of [0, 1]) {
                try {
                    const r = sm2.doDecrypt(hex, privateKey, mode);
                    if (r) return r;
                } catch (e) { /* try next */ }
            }
        }
        return null;
    }

    /**
     * 私钥签名（与 Java Signature.sign() 互通）
     * @returns {string|null} Base64 签名
     */
    static signByPrivateKey(data, privateKeyBase64) {
        const privateKey = KeyUtils.createPrivateKey(privateKeyBase64);
        if (!privateKey) return null;
        const signHex = sm2.doSignature(data, privateKey, { hash: true, der: true });
        return Buffer.from(signHex, 'hex').toString('base64');
    }

    /**
     * 公钥验签
     * @returns {boolean}
     */
    static verifyByPublicKey(data, publicKeyBase64, signatureBase64) {
        const publicKey = KeyUtils.createPublicKey(publicKeyBase64);
        if (!publicKey) return false;
        const signHex = Buffer.from(signatureBase64, 'base64').toString('hex');
        return sm2.doVerifySignature(data, signHex, publicKey, { hash: true, der: true });
    }
}

module.exports = Sm2Util;
