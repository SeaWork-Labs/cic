/**
 * 互认平台签署技能 - sign_client.js
 * 适配 PC（Node.js）和移动端（浏览器 / WebView / 小程序）
 * 配置从技能目录下的 config.yaml 读取
 * SM2 加解密复用 sm2/Sm2Util.js，与 Java(BouncyCastle 1.70) 后端互通
 *
 * 已实现全部接口：
 *   1. health           POST /admin/health
 *   2. login            POST /admin/login
 *   3. accountList      POST /admin/user/account/list
 *   4. sealList         POST /admin/seal/self
 *   5. signCommit       POST /admin/sign/signCommit          (PDF / OFD)
 *   6. signOtherCommit  POST /admin/sign/signOtherCommit     (其他文件)
 *   7. verify           POST /sign/verify                    (互认核验)
 */

// ========== 调试开关 ==========
const DEBUG = process.env.SIGN_DEBUG !== '0'; // 默认开启，设 SIGN_DEBUG=0 关闭
function dbg(...args) {
  if (DEBUG) console.error(...args);
}
function mask(v, keep = 8) {
  if (v === undefined || v === null) return v;
  const s = String(v);
  if (s.length <= keep * 2) return '***';
  return s.slice(0, keep) + '...' + s.slice(-keep);
}

// ========== 运行时检测 ==========
const Runtime = (() => {
  const isNode =
    typeof process !== 'undefined' &&
    process.versions &&
    process.versions.node;

  const isMiniProgram =
    typeof wx !== 'undefined' && typeof wx.request === 'function';

  const isBrowser =
    typeof window !== 'undefined' && typeof fetch === 'function';

  return {
    isNode,
    isMiniProgram,
    isBrowser,
    isMobile:
      isMiniProgram ||
      (isBrowser && /Mobi|Android|iPhone/i.test(navigator.userAgent)),
  };
})();

// ========== 加解密适配 ==========
let Sm2Util;
if (Runtime.isNode) {
  Sm2Util = require('./sm2/Sm2Util');
} else if (typeof globalThis !== 'undefined' && globalThis.Sm2Util) {
  Sm2Util = globalThis.Sm2Util;
} else {
  throw new Error('移动端需注入 globalThis.Sm2Util');
}

// ========== 极简 YAML 解析 ==========
function parseSimpleYaml(text) {
  const result = {};
  text.split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const idx = trimmed.indexOf(':');
    if (idx === -1) return;
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  });
  return result;
}

// ========== 配置加载 ==========
let config = {};

function loadConfig() {
  if (Runtime.isNode) {
    const fs = require('fs');
    const path = require('path');
    const configPath = path.join(__dirname, '..', 'config.yaml');
    if (!fs.existsSync(configPath)) {
      throw new Error('config.yaml 不存在: ' + configPath);
    }
    config = parseSimpleYaml(fs.readFileSync(configPath, 'utf-8'));
  } else if (typeof globalThis !== 'undefined' && globalThis.MutualSignConfig) {
    config = { ...globalThis.MutualSignConfig };
  } else {
    throw new Error('移动端需注入 globalThis.MutualSignConfig');
  }

  dbg('[DEBUG][loadConfig] 配置摘要:');
  dbg(
    JSON.stringify(
      {
        seal_server_url: config.seal_server_url,
        seal_appid: config.seal_appid,
        seal_appSecret: mask(config.seal_appSecret),
        seal_account: mask(config.seal_account, 20),
        seal_password: mask(config.seal_password, 20),
        seal_serverPublicKey: mask(config.seal_serverPublicKey, 20),
        seal_clientPrivateKey: mask(config.seal_clientPrivateKey, 20),
      },
      null,
      2
    )
  );

  return config;
}

function configure(userConfig) {
  config = { ...config, ...userConfig };
}

// ========== JSON 请求适配 ==========
async function httpPost(path, body, extraHeaders = {}) {
  const url = (config.seal_server_url || config.base_url).replace(/\/$/, '') + path;
  const headers = {
    'Content-Type': 'application/json; charset=UTF-8',
    appid: config.seal_appid,
    secret: config.seal_appSecret,
    ...extraHeaders,
  };

  dbg('[DEBUG][httpPost] URL:', url);
  dbg('[DEBUG][httpPost] headers:', JSON.stringify({
    'Content-Type': headers['Content-Type'],
    appid: headers.appid,
    secret: mask(headers.secret),
    token: headers.token ? mask(headers.token) : undefined,
  }));
  dbg('[DEBUG][httpPost] body:', JSON.stringify(body));

  if (Runtime.isNode) return nodePost(url, headers, body);
  if (Runtime.isMiniProgram) return miniProgramPost(url, headers, body);
  return browserPost(url, headers, body);
}

function nodePost(url, headers, body) {
  const https = require('https');
  const http = require('http');
  const { URL } = require('url');
  const parsed = new URL(url);
  const client = parsed.protocol === 'https:' ? https : http;
  const payload = JSON.stringify(body);

  return new Promise((resolve, reject) => {
    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(payload) },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          dbg('[DEBUG][nodePost] HTTP status:', res.statusCode);
          dbg('[DEBUG][nodePost] raw response:', data);
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error('响应解析失败: ' + data));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function miniProgramPost(url, headers, body) {
  return new Promise((resolve, reject) => {
    wx.request({
      url,
      method: 'POST',
      header: headers,
      data: body,
      success: (res) => {
        dbg('[DEBUG][miniProgramPost] raw response:', JSON.stringify(res.data));
        resolve(res.data);
      },
      fail: reject,
    });
  });
}

async function browserPost(url, headers, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  dbg('[DEBUG][browserPost] HTTP status:', res.status);
  dbg('[DEBUG][browserPost] raw response:', text);
  return JSON.parse(text);
}

// ========== multipart 请求适配 ==========
function buildFormData(fields = {}, files = {}) {
  if (Runtime.isNode) {
    const FormData = require('form-data');
    const form = new FormData();
    Object.entries(fields).forEach(([k, v]) => {
      form.append(k, v);
    });
    Object.entries(files).forEach(([k, v]) => {
      form.append(k, v);
    });
    return form;
  }

  if (Runtime.isMiniProgram) {
    return { fields, files };
  }

  const form = new FormData();
  Object.entries(fields).forEach(([k, v]) => {
    form.append(k, v);
  });
  Object.entries(files).forEach(([k, v]) => {
    form.append(k, v);
  });
  return form;
}

async function httpPostMultipart(path, form, extraHeaders = {}) {
  const url = (config.seal_server_url || config.base_url).replace(/\/$/, '') + path;
  const headers = {
    appid: config.seal_appid,
    secret: config.seal_appSecret,
    ...extraHeaders,
  };

  dbg('[DEBUG][httpPostMultipart] URL:', url);
  dbg('[DEBUG][httpPostMultipart] extra headers:', JSON.stringify({
    appid: headers.appid,
    secret: mask(headers.secret),
    token: headers.token ? mask(headers.token) : undefined,
  }));

  if (Runtime.isNode) {
    // 打印 form 的 headers（含 boundary）和字段
    try {
      const fh = form.getHeaders();
      dbg('[DEBUG][httpPostMultipart] form headers:', JSON.stringify(fh));
    } catch (e) { /* ignore */ }

    return new Promise((resolve, reject) => {
      const https = require('https');
      const http = require('http');
      const { URL } = require('url');
      const parsed = new URL(url);
      const client = parsed.protocol === 'https:' ? https : http;

      const req = client.request(
        {
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method: 'POST',
          headers: { ...headers, ...form.getHeaders() },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            dbg('[DEBUG][httpPostMultipart] HTTP status:', res.statusCode);
            dbg('[DEBUG][httpPostMultipart] raw response:', data);
            try {
              resolve(JSON.parse(data));
            } catch (e) {
              reject(new Error('响应解析失败: ' + data));
            }
          });
        }
      );
      req.on('error', reject);
      form.pipe(req);
    });
  }

  if (Runtime.isMiniProgram) {
    const { fields = {}, files = {} } = form;
    const fileField = Object.keys(files)[0];
    if (!fileField) throw new Error('小程序端至少需要一个文件字段');
    return new Promise((resolve, reject) => {
      wx.uploadFile({
        url,
        filePath: files[fileField],
        name: fileField,
        formData: fields,
        header: headers,
        success: (res) => {
          dbg('[DEBUG][httpPostMultipart] raw response:', res.data);
          try {
            resolve(JSON.parse(res.data));
          } catch (e) {
            reject(new Error('响应解析失败: ' + res.data));
          }
        },
        fail: reject,
      });
    });
  }

  const res = await fetch(url, { method: 'POST', headers, body: form });
  const text = await res.text();
  dbg('[DEBUG][httpPostMultipart] HTTP status:', res.status);
  dbg('[DEBUG][httpPostMultipart] raw response:', text);
  return JSON.parse(text);
}

// ========== 通用解密 ==========
function decryptPayload(data) {
  dbg('[DEBUG][decryptPayload] 密文(Base64) 长度:', data ? data.length : 0);
  dbg('[DEBUG][decryptPayload] 密文前 80 字符:', data ? data.slice(0, 80) + '...' : '(空)');
  const plain = Sm2Util.decrypt(data, config.seal_clientPrivateKey);
  if (!plain) throw new Error('SM2 解密失败，请检查 seal_clientPrivateKey');
  dbg('[DEBUG][decryptPayload] 解密后明文:', plain);
  return JSON.parse(plain);
}

// ========== 签章参数校验 ==========

/**
 * signCommit（PDF / OFD）的明文校验
 * 必填：flag、signList[].sealType、signList[].pin、signList[].posPages、posX、posY、sealSignType
 */
function normalizeSignCommitData(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('signCommit 需要 data 对象');
  }
  if (data.flag === undefined || data.flag === null) {
    throw new Error('signCommit 需要 flag（0：否 1：是）');
  }
  if (!Array.isArray(data.signList) || data.signList.length === 0) {
    throw new Error('signCommit 需要非空 signList 数组');
  }

  const signList = data.signList.map((item, i) => {
    if (!item.sealType) throw new Error(`signList[${i}] 缺少 sealType`);
    if (!item.pin) throw new Error(`signList[${i}] 缺少 pin`);
    if (!/^\d{6}$/.test(item.pin)) {
      throw new Error(`signList[${i}] 的 pin 必须是 6 位数字`);
    }
    if (!item.posPages) throw new Error(`signList[${i}] 缺少 posPages`);
    if (!item.posX) throw new Error(`signList[${i}] 缺少 posX`);
    if (!item.posY) throw new Error(`signList[${i}] 缺少 posY`);
    if (item.sealSignType === undefined || item.sealSignType === null) {
      throw new Error(`signList[${i}] 缺少 sealSignType`);
    }
    return {
      sealType: String(item.sealType),
      pin: String(item.pin),
      posPages: String(item.posPages),
      posX: String(item.posX),
      posY: String(item.posY),
      sealSignType: String(item.sealSignType),
    };
  });

  return {
    flag: String(data.flag),
    signList,
  };
}

/**
 * signOtherCommit（除 PDF/OFD 外的文件）的明文校验
 * 必填：flag、signList[].sealType、signList[].pin
 * 位置参数不传、不补，严格按文档结构
 */
function normalizeSignOtherCommitData(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('signOtherCommit 需要 data 对象');
  }
  if (data.flag === undefined || data.flag === null) {
    throw new Error('signOtherCommit 需要 flag（0：否 1：是）');
  }
  if (!Array.isArray(data.signList) || data.signList.length === 0) {
    throw new Error('signOtherCommit 需要非空 signList 数组');
  }

  const signList = data.signList.map((item, i) => {
    if (!item.sealType) throw new Error(`signList[${i}] 缺少 sealType`);
    if (!item.pin) throw new Error(`signList[${i}] 缺少 pin`);
    if (!/^\d{6}$/.test(item.pin)) {
      throw new Error(`signList[${i}] 的 pin 必须是 6 位数字`);
    }
    // 严格按文档，只保留 sealType 和 pin
    return {
      sealType: String(item.sealType),
      pin: String(item.pin),
    };
  });

  return {
    flag: String(data.flag),
    signList,
  };
}

// ========== 1. 健康检测 ==========
async function health() {
  dbg('[DEBUG][health] 开始健康检测');
  const r = await httpPost('/admin/health', {});
  dbg('[DEBUG][health] 结果:', JSON.stringify(r));
  return r;
}

// ========== 2. 登录 ==========
async function login() {
  const body = {
    gmCode: config.seal_account,
    password: config.seal_password,
  };

  dbg('[DEBUG][login] 请求体(脱敏):');
  dbg(JSON.stringify({
    gmCode: body.gmCode ? mask(body.gmCode, 20) + ' (len=' + body.gmCode.length + ')' : '',
    password: body.password ? mask(body.password, 20) + ' (len=' + body.password.length + ')' : '',
  }, null, 2));

  const res = await httpPost('/admin/login', body);
  if (res.code !== 1) throw new Error(`[${res.code}] ${res.message}`);
  const decrypted = decryptPayload(res.data);
  dbg('[DEBUG][login] 登录成功, token:', mask(decrypted.token));
  return { token: decrypted.token, raw: res };
}

// ========== 3. 认证列表 ==========
async function accountList({ token }) {
  if (!token) throw new Error('accountList 需要 token');
  const res = await httpPost('/admin/user/account/list', {}, { token });
  if (res.code !== 1) throw new Error(`[${res.code}] ${res.message}`);
  return decryptPayload(res.data);
}

// ========== 4. 查询印章列表 ==========
async function sealList({ token }) {
  if (!token) throw new Error('sealList 需要 token');
  const res = await httpPost('/admin/seal/self', {}, { token });
  if (res.code !== 1) throw new Error(`[${res.code}] ${res.message}`);
  return decryptPayload(res.data);
}

// ========== 5. 签章接口（PDF / OFD） ==========
async function signCommit({ token, file, data }) {
  if (!token) throw new Error('signCommit 需要 token');
  if (!file) throw new Error('signCommit 需要 file');

  const normalized = normalizeSignCommitData(data);

  dbg('========================================');
  dbg('[DEBUG][signCommit] 加密前明文 data:');
  dbg(JSON.stringify(normalized, null, 2));

  const encryptedData = Sm2Util.encrypt(
    JSON.stringify(normalized),
    config.seal_serverPublicKey
  );
  if (!encryptedData) {
    throw new Error('SM2 加密失败，请检查 seal_serverPublicKey');
  }

  dbg('[DEBUG][signCommit] 加密后 data (Base64):');
  dbg(encryptedData);
  dbg('[DEBUG][signCommit] 密文长度:', encryptedData.length);
  dbg('========================================');

  const form = buildFormData({ data: encryptedData }, { file });
  const res = await httpPostMultipart('/admin/sign/signCommit', form, { token });
  if (res.code !== 1) throw new Error(`[${res.code}] ${res.message}`);
  const result = decryptPayload(res.data);
  dbg('[DEBUG][signCommit] 最终结果:', JSON.stringify(result, null, 2));
  return result;
}

// ========== 6. 签章其他文件 ==========
async function signOtherCommit({ token, file, data }) {
  if (!token) throw new Error('signOtherCommit 需要 token');
  if (!file) throw new Error('signOtherCommit 需要 file');

  const normalized = normalizeSignOtherCommitData(data);

  dbg('========================================');
  dbg('[DEBUG][signOtherCommit] 加密前明文 data:');
  dbg(JSON.stringify(normalized, null, 2));

  const encryptedData = Sm2Util.encrypt(
    JSON.stringify(normalized),
    config.seal_serverPublicKey
  );
  if (!encryptedData) {
    throw new Error('SM2 加密失败，请检查 seal_serverPublicKey');
  }

  dbg('[DEBUG][signOtherCommit] 加密后 data (Base64):');
  dbg(encryptedData);
  dbg('[DEBUG][signOtherCommit] 密文长度:', encryptedData.length);
  dbg('========================================');

  const form = buildFormData({ data: encryptedData }, { file });
  const res = await httpPostMultipart('/admin/sign/signOtherCommit', form, { token });
  if (res.code !== 1) throw new Error(`[${res.code}] ${res.message}`);
  const result = decryptPayload(res.data);
  dbg('[DEBUG][signOtherCommit] 最终结果:', JSON.stringify(result, null, 2));
  return result;
}

// ========== 7. 互认核验 ==========
async function verify({ token, file }) {
  if (!token) throw new Error('verify 需要 token');
  if (!file) throw new Error('verify 需要 file');

  dbg('========================================');
  dbg('[DEBUG][verify] 上传文件核验，无 data 字段');
  dbg('========================================');

  const form = buildFormData({}, { file });
  const res = await httpPostMultipart('/sign/verify', form, { token });
  if (res.code !== 1) throw new Error(`[${res.code}] ${res.message}`);
  const result = decryptPayload(res.data);
  dbg('[DEBUG][verify] 最终结果:', JSON.stringify(result, null, 2));
  return result;
}

// ========== CLI 入口 ==========
function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    }
  }
  return args;
}

async function cliMain() {
  const command = process.argv[2];
  const args = parseCliArgs(process.argv.slice(3));
  const fs = require('fs');
  const path = require('path');

  loadConfig();

  dbg('[DEBUG][cliMain] command:', command);
  dbg('[DEBUG][cliMain] args:', JSON.stringify(args));

  async function ensureToken() {
    if (args.token) return args.token;
    const r = await login();
    return r.token;
  }

  function resolveData() {
    if (args['data-file']) {
      const p = path.resolve(args['data-file']);
      if (!fs.existsSync(p)) throw new Error('data 文件不存在: ' + p);
      const raw = fs.readFileSync(p, 'utf-8');
      dbg('[DEBUG][resolveData] 从文件读取:', p);
      dbg('[DEBUG][resolveData] 文件内容:', raw);
      return JSON.parse(raw);
    }
    if (args.data) {
      dbg('[DEBUG][resolveData] 从参数读取 --data');
      return JSON.parse(args.data);
    }
    throw new Error('需要 --data 或 --data-file');
  }

  function resolveDataFromShortArgs() {
    if (!args['sign-list']) throw new Error('缺少 --sign-list');
    return {
      flag: args.flag || '0',
      signList: JSON.parse(args['sign-list']),
    };
  }

  switch (command) {
    case 'health':
      console.log(JSON.stringify(await health(), null, 2));
      break;

    case 'login':
      console.log(JSON.stringify(await login(), null, 2));
      break;

    case 'account-list': {
      const token = await ensureToken();
      console.log(JSON.stringify(await accountList({ token }), null, 2));
      break;
    }

    case 'seal-list': {
      const token = await ensureToken();
      console.log(JSON.stringify(await sealList({ token }), null, 2));
      break;
    }

    case 'sign-commit': {
      if (!args.file) throw new Error('用法: node sign_client.js sign-commit --file <path> (--data <json> | --data-file <path>) [--token <token>]');
      const token = await ensureToken();
      const filePath = path.resolve(args.file);
      if (!fs.existsSync(filePath)) throw new Error('文件不存在: ' + filePath);

      dbg('[DEBUG][sign-commit] 文件:', filePath, '大小:', fs.statSync(filePath).size);

      let data;
      if (args.data || args['data-file']) data = resolveData();
      else if (args['sign-list']) data = resolveDataFromShortArgs();
      else throw new Error('需要 --data、--data-file 或 --sign-list');

      const result = await signCommit({
        token,
        file: fs.createReadStream(filePath),
        data,
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    case 'sign-other-commit': {
      if (!args.file) throw new Error('用法: node sign_client.js sign-other-commit --file <path> (--data <json> | --data-file <path> | --sign-list <json>) [--flag <0|1>] [--token <token>]');
      const token = await ensureToken();
      const filePath = path.resolve(args.file);
      if (!fs.existsSync(filePath)) throw new Error('文件不存在: ' + filePath);

      dbg('[DEBUG][sign-other-commit] 文件:', filePath, '大小:', fs.statSync(filePath).size);

      let data;
      if (args.data || args['data-file']) data = resolveData();
      else if (args['sign-list']) data = resolveDataFromShortArgs();
      else throw new Error('需要 --data、--data-file 或 --sign-list');

      const result = await signOtherCommit({
        token,
        file: fs.createReadStream(filePath),
        data,
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    case 'verify': {
      if (!args.file) throw new Error('用法: node sign_client.js verify --file <path> [--token <token>]');
      const token = await ensureToken();
      const filePath = path.resolve(args.file);
      if (!fs.existsSync(filePath)) throw new Error('文件不存在: ' + filePath);

      dbg('[DEBUG][verify] 文件:', filePath, '大小:', fs.statSync(filePath).size);

      const result = await verify({
        token,
        file: fs.createReadStream(filePath),
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    default:
      console.error(
        [
          '可用命令:',
          '  health',
          '  login',
          '  account-list [--token <token>]',
          '  seal-list [--token <token>]',
          '  sign-commit --file <path> (--data <json> | --data-file <path> | --sign-list <json>) [--token <token>]',
          '  sign-other-commit --file <path> (--data <json> | --data-file <path> | --sign-list <json>) [--flag <0|1>] [--token <token>]',
          '  verify --file <path> [--token <token>]',
        ].join('\n')
      );
      process.exit(1);
  }
}

// ========== 导出 ==========
const skill = {
  name: 'mutual-sign-skill',
  version: '1.0',
  configure,
  loadConfig,
  health,
  login,
  accountList,
  sealList,
  signCommit,
  signOtherCommit,
  verify,
  Sm2Util,
};

if (Runtime.isNode) {
  module.exports = skill;
  if (require.main === module) {
    cliMain().catch((err) => {
      console.error(JSON.stringify({ error: true, message: err.message }));
      process.exit(1);
    });
  }
}

if (typeof globalThis !== 'undefined') {
  globalThis.MutualSignSkill = skill;
}