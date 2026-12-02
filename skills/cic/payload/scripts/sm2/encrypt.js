/**
 * SM2 加密脚本 —— 与国信公链电子印章平台 Java 后端（BouncyCastle 1.70）互通
 *
 * 用法: node encrypt.js <公钥> <明文>
 *   公钥支持：X509 SPKI DER Base64（MFkw...）/ 65 字节裸公钥 hex（04...）
 * 输出：Base64 密文（04 + X + Y + C2 + C3，与 Java new SM2Engine() 完全一致）
 */
const Sm2Util = require('./Sm2Util');

const publicKeyInput = process.argv[2];
const plain = process.argv[3];

if (!publicKeyInput || !plain) {
    console.error('用法: node encrypt.js <公钥> <明文>');
    console.error('  公钥支持：X509 DER Base64 或 65 字节裸公钥 hex');
    process.exit(1);
}

const cipher = Sm2Util.encrypt(plain, publicKeyInput);
if (!cipher) {
    console.error('加密失败：公钥格式无法解析');
    process.exit(1);
}
console.log('=== 密文(Base64) ===');
console.log(cipher);
