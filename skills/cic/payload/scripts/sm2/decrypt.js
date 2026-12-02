/**
 * SM2 解密脚本 —— 与国信公链电子印章平台 Java 后端（BouncyCastle 1.70）互通
 *
 * 关键兼容点（已实测验证）：
 * 1. 密文格式：Java 端 new SM2Engine() 实际输出为 C1C2C3 排列（非 skill 文档所述 C1C3C2）
 *    → sm-crypto 需传 cipherMode=0
 * 2. C1 前缀：Java 端输出 04 + X + Y（带 04），sm-crypto 期望 X + Y（无 04）→ 需去掉前缀
 * 3. 私钥格式：PKCS8 DER 可能带公钥（私钥在中部 0420 标记后）→ 按 ASN.1 解析
 *
 * 用法: node decrypt.js <私钥> [密文文件]
 *   私钥支持：64位hex / PKCS8 DER Base64（带或不带公钥）
 *   密文文件默认 cipher.txt（Base64 密文）
 */
const sm2 = require('sm-crypto').sm2;
const fs = require('fs');

const cipherFile = process.argv[3] || __dirname + '/cipher.txt';
const cipherBase64 = fs.readFileSync(cipherFile, 'utf8').trim();
const keyInput = process.argv[2];

if (!keyInput) {
    console.error('缺少私钥参数。用法: node decrypt.js <64位hex私钥 | PKCS8 Base64私钥> [密文文件]');
    process.exit(1);
}

/** 从 PKCS8 DER / hex 提取私钥 d 值 */
function createPrivateKey(input) {
    if (/^[0-9a-fA-F]{64}$/.test(input)) return input.toLowerCase();
    try {
        const hex = Buffer.from(input, 'base64').toString('hex');
        if (hex.length === 64) return hex;
        const marker = '0420'; // OCTET STRING 长度 32（私钥 d）
        const idx = hex.indexOf(marker);
        if (idx !== -1 && hex.length - idx - 4 >= 64) return hex.substr(idx + 4, 64);
        if (hex.length >= 64) return hex.slice(-64);
    } catch (e) { /* fallthrough */ }
    return null;
}

/** 解密：自动处理 04 前缀 + 尝试 C1C2C3 / C1C3C2 两种排列 */
function tryDecrypt(cipherHex, privateKey) {
    const candidates = cipherHex.startsWith('04') ? [cipherHex.slice(2), cipherHex] : [cipherHex];
    for (const hex of candidates) {
        for (const mode of [0, 1]) { // 0=C1C2C3(Java实测), 1=C1C3C2
            try {
                const r = sm2.doDecrypt(hex, privateKey, mode);
                if (r) return r;
            } catch (e) { /* try next */ }
        }
    }
    return null;
}

const privateKey = createPrivateKey(keyInput);
if (!privateKey) {
    console.error('私钥格式无法解析');
    process.exit(1);
}

const cipherHex = Buffer.from(cipherBase64, 'base64').toString('hex');
const result = tryDecrypt(cipherHex, privateKey);
if (result === null) {
    console.error('解密失败：密文与私钥不匹配，或密文格式不受支持');
    process.exit(1);
}
console.log('=== 解密结果 ===');
console.log(result);
