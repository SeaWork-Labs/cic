#!/usr/bin/env node
/**
 * 印章可视化签署工作台 · 本地桥接服务（纯 Node 实现，零第三方依赖）
 *
 * 作用：为 seal-sign-ui/index.html 提供本地 HTTP 接口，接收界面拖拽出的签章参数，
 *      在技能根目录调用 scripts/sign_client.js 执行 sign-commit，下载已签章文件并落盘结果。
 *
 * 用法（在技能根目录内，后台运行）：
 *   node <技能目录>/seal-sign-ui/bridge.js --file "<文件绝对路径>" --open --exit-after-sign
 *
 * 可选参数：
 *   --file <path>      预载待签署文件（必须为 PDF；界面打开即自动载入）
 *   --open             自动唤起系统默认浏览器打开签署界面
 *   --exit-after-sign  签章结果落盘后数秒自动退出（WorkBuddy 依赖该行为判断结束）
 *   --skill-root <dir> 显式指定技能根目录（含 scripts/sign_client.js 与 config.yaml）
 *   --node <exe>       显式指定执行 sign_client.js 的 node
 *   --port <n>         指定起始端口（默认从 8765 起顺延）
 *
 * 说明：本文件不依赖 Python；DF/OFD 能力边界见技能 SKILL.md「七、可视化页面签章」。
 */
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

/* ------------------------------ 路径与常量 ------------------------------ */

const BASE = __dirname;                                  // <技能目录>/seal-sign-ui
const UPLOADS = path.join(BASE, "uploads");
const OUTPUTS = path.join(BASE, "outputs");
const SEALS_JSON = path.join(BASE, "seals.json");        // 印章列表缓存（含 base64 图）
const SIGN_PARAMS = path.join(BASE, "sign_params.json"); // 最近一次签章参数（已脱敏，不含密码）
const LAST_RESULT = path.join(BASE, "last_result.json"); // 最近一次签署结果（供 WorkBuddy 回报）
const SKILL_LOG = path.join(BASE, "skill_output.log");   // 技能命令完整输出（排障用）
const RUN_OUT = path.join(BASE, "_run_stdout.log");      // 单次调用 stdout 落盘
const RUN_ERR = path.join(BASE, "_run_stderr.log");      // 单次调用 stderr 落盘
const CFG_FILE = path.join(BASE, "workbench.json");      // 本机路径配置（可选）

const PORT_START = 8765;
const PORT_END = 8789;
const EXIT_DELAY = 6000;      // 结果落盘后自动退出延迟（毫秒）
const SIGN_TIMEOUT = 320000;  // 签章命令超时
const DOWNLOAD_TIMEOUT = 120000;

const OFD_MSG = "可视化页面签章暂不支持 OFD（浏览器无法预览 OFD）；" +
                "请改用指令签章方式（方式 2）对该文件签章。";

/* ------------------------------ 参数与配置 ------------------------------ */

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

function loadCfg() {
  try {
    const o = JSON.parse(fs.readFileSync(CFG_FILE, "utf8"));
    return o && typeof o === "object" ? o : {};
  } catch (e) {
    return {};
  }
}
const CFG = loadCfg();

function isFile(p) {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch (e) {
    return false;
  }
}

/** 技能根目录：命令行 > 环境变量 > workbench.json > 内置布局（上一级） > 自动探测 */
function resolveSkillRoot() {
  for (const v of [argValue("--skill-root"), process.env.SEAL_SIGN_SKILL_ROOT, CFG.skillRoot]) {
    if (v && isFile(path.join(v, "scripts", "sign_client.js"))) return path.resolve(v);
  }
  const roots = [];
  const push = (p) => {
    if (p && isFile(path.join(p, "scripts", "sign_client.js")) && !roots.includes(p)) roots.push(p);
  };
  push(path.dirname(BASE)); // 内置布局：<技能目录>/seal-sign-ui/bridge.js
  const home = os.homedir();
  const skills = path.join(home, ".workbuddy", "skills");
  try {
    for (const d of fs.readdirSync(skills)) {
      const p1 = path.join(skills, d);
      push(p1);
      try {
        for (const d2 of fs.readdirSync(p1)) push(path.join(p1, d2));
      } catch (e) { /* 非目录 */ }
    }
  } catch (e) { /* skills 目录不存在 */ }
  for (const base of [path.join(home, "Desktop"), path.join(home, "Downloads")]) {
    try {
      for (const d of fs.readdirSync(base)) push(path.join(base, d));
    } catch (e) { /* 忽略 */ }
  }
  const withCfg = roots.filter((r) => fs.existsSync(path.join(r, "config.yaml")));
  return (withCfg.length ? withCfg : roots)[0] || null;
}

/** 执行 sign_client.js 的 node：命令行 > 环境变量 > 配置 > 当前进程自身 */
function resolveNode() {
  const v = argValue("--node") || process.env.SEAL_SIGN_NODE || CFG.nodePath;
  if (v && isFile(v)) return v;
  return process.execPath; // 桥接本身就跑在 node 上，直接复用，无需探测托管路径
}

const SKILL_ROOT = resolveSkillRoot();
const NODE = resolveNode();

function hasSkill() {
  return !!SKILL_ROOT && isFile(path.join(SKILL_ROOT, "scripts", "sign_client.js"));
}
function hasConfig() {
  return !!SKILL_ROOT && fs.existsSync(path.join(SKILL_ROOT, "config.yaml"));
}

/* ------------------------------ 预载文件 ------------------------------ */

let PRELOAD_FILE = null;
const pv = argValue("--file");
if (pv) {
  try {
    const p = path.resolve(pv);
    if (fs.existsSync(p)) PRELOAD_FILE = p;
  } catch (e) { /* 忽略 */ }
}
let CURRENT_FILE = PRELOAD_FILE;

const EXIT_AFTER_SIGN = process.argv.includes("--exit-after-sign");
const isOfd = (p) => !!p && path.extname(p).toLowerCase() === ".ofd";

function preloadInfo() {
  if (!PRELOAD_FILE || !fs.existsSync(PRELOAD_FILE)) return null;
  const st = fs.statSync(PRELOAD_FILE);
  return {
    path: PRELOAD_FILE,
    name: path.basename(PRELOAD_FILE),
    size: st.size,
    type: isOfd(PRELOAD_FILE) ? "ofd" : "pdf",
  };
}

/* ------------------------------ 结果与退出 ------------------------------ */

let exitArmed = false;
function scheduleExit(delay = EXIT_DELAY) {
  if (!EXIT_AFTER_SIGN || exitArmed) return;
  exitArmed = true;
  setTimeout(() => {
    process.stdout.write("BRIDGE EXIT (sign finished, result written to last_result.json)\n");
    process.exit(0);
  }, delay).unref();
}

/* PIN 脱敏：任何落盘 / 回传的副本文档都不保留 6 位签署密码。
   印章编号、页码、坐标照旧保留 —— 够排障与结果回报，密码不落盘。 */
function maskPins(obj) {
  const clone = JSON.parse(JSON.stringify(obj == null ? {} : obj));
  (function walk(o) {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (Object.prototype.hasOwnProperty.call(o, "pin")) o.pin = "***";
    Object.keys(o).forEach((k) => walk(o[k]));
  })(clone);
  return clone;
}

function writeResult(obj) {
  const out = maskPins(obj);
  if (!out.time) {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, "0");
    out.time = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ` +
               `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  }
  try {
    fs.writeFileSync(LAST_RESULT, JSON.stringify(out, null, 2), "utf8");
  } catch (e) { /* 忽略 */ }
  scheduleExit();
  return out;
}

/* ------------------------------ 技能命令调用 ------------------------------ */

function readText(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch (e) {
    return "";
  }
}

function writeSkillLog(args, code, stdout, stderr, note) {
  try {
    const now = new Date().toISOString();
    fs.appendFileSync(
      SKILL_LOG,
      `\n${"=".repeat(70)}\n[${now}] cmd: ${args[0] || ""}\n` +
        (note ? `note: ${note}\n` : "") +
        `returncode: ${code}\n--- STDOUT (${stdout.length} chars) ---\n${stdout}\n` +
        `--- STDERR (${stderr.length} chars) ---\n${stderr}\n`,
      "utf8"
    );
  } catch (e) { /* 忽略 */ }
}

/**
 * 调用技能脚本。输出重定向到文件而非管道：Node 在 Windows 上对管道的写入是异步的，
 * 脚本 process.exit() 会丢弃未刷出的缓冲，真正报错会凭空消失；文件写入是同步的，不会丢。
 */
function runSkill(args, timeout = SIGN_TIMEOUT) {
  if (!hasSkill()) {
    throw new Error("未找到「全国电子印章互认平台」技能（缺少 scripts/sign_client.js）；" +
                    "请确认技能已安装，或用 --skill-root 指定其目录");
  }
  const env = Object.assign({}, process.env, {
    NODE_PATH: path.join(SKILL_ROOT, "node_modules"),
    SIGN_DEBUG: process.env.SIGN_DEBUG || "0", // 关闭脚本调试噪音（单次可达数 MB）
  });
  const fo = fs.openSync(RUN_OUT, "w");
  const fe = fs.openSync(RUN_ERR, "w");
  let status = null;
  let timedOut = false;
  try {
    const r = spawnSync(NODE, [path.join(SKILL_ROOT, "scripts", "sign_client.js"), ...args], {
      cwd: SKILL_ROOT,
      env,
      stdio: ["ignore", fo, fe],
      timeout,
    });
    if (r.error && (r.error.code === "ETIMEDOUT" || r.signal)) timedOut = true;
    status = r.status;
  } finally {
    fs.closeSync(fo);
    fs.closeSync(fe);
  }
  const stdout = readText(RUN_OUT);
  const stderr = readText(RUN_ERR);
  writeSkillLog(args, timedOut ? "TIMEOUT" : status, stdout, stderr,
                timedOut ? `命令超过 ${timeout}ms 未结束，已终止` : "");
  if (timedOut) {
    const e = new Error("timeout");
    e.code = "ETIMEDOUT";
    e.stdout = stdout;
    e.stderr = stderr;
    throw e;
  }
  return { returncode: status, stdout, stderr };
}

/* ------------------------------ 输出解析 ------------------------------ */

/** 从混杂调试日志的输出里逐个抽出顶层 JSON 数组 */
function extractJsonArrays(out) {
  const found = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== "[") continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = i; j < out.length; j++) {
      const c = out[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "[") depth++;
      else if (c === "]") {
        depth--;
        if (depth === 0) { end = j + 1; break; }
      }
    }
    if (end > 0) {
      try {
        found.push(JSON.parse(out.slice(i, end)));
      } catch (e) { /* 不是完整 JSON，跳过 */ }
      i = end - 1;
    }
  }
  return found;
}

/** 从 seal-list 输出中提取印章数组，转为界面可用结构（含 base64 印章图） */
function parseSealList(out) {
  let best = null;
  for (const arr of extractJsonArrays(out)) {
    if (Array.isArray(arr) && arr.length && arr[0] && typeof arr[0] === "object" && "sealType" in arr[0]) {
      if (!best || arr.length > best.length) best = arr;
    }
  }
  if (!best) return [];
  return best.map((s) => {
    const pic = s.sealPerPic || s.sealImg || "";
    const img = pic && !String(pic).startsWith("data:") ? "data:image/png;base64," + pic : pic;
    return {
      sealType: String(s.sealType == null ? "" : s.sealType),
      name: s.seal_name || s.sealName || ("印章 " + (s.sealType == null ? "" : s.sealType)),
      img: img,
      sealSize: s.sealSize || "",
      expTime: s.exp_time || "",
    };
  });
}

/**
 * 技能脚本对每条签章记录都要求 posPages / posX 非空（空字符串会被判为「缺少字段」，
 * 整条命令直接 exit=1 且不发起任何请求）。骑缝条目按语义补占位值：
 * 页码取全文档范围、posX 取页面水平中线；实际落章由 sealSignType="1" 决定。
 */
function normalizeSignList(signList) {
  return (signList || []).map((it) => {
    const o = Object.assign({}, it);
    if (String(o.sealSignType == null ? "0" : o.sealSignType) === "1") {
      if (!String(o.posPages || "").trim()) o.posPages = "1";
      if (!String(o.posX || "").trim()) o.posX = "0.5";
    }
    return o;
  });
}

function safeName(name, dflt = "file") {
  let s = path.basename(decodeURIComponent(String(name || dflt)));
  s = s.replace(/[\\/]/g, "_").replace(/[<>:"|?*\x00-\x1f]/g, "_").trim();
  return s || dflt;
}

function revealInFileManager(p) {
  try {
    if (process.platform === "win32") {
      spawn("explorer", ["/select," + p], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", ["-R", p], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [path.dirname(p)], { detached: true, stdio: "ignore" }).unref();
    }
  } catch (e) { /* 忽略 */ }
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch (e) { /* 忽略 */ }
}

async function downloadTo(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error("下载内容为空");
  fs.writeFileSync(dest, buf);
  return buf.length;
}

/* ------------------------------ HTTP 服务 ------------------------------ */

function sendJson(res, obj, code = 200) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendFile(res, p, mime, downloadName) {
  let buf;
  try {
    buf = fs.readFileSync(p);
  } catch (e) {
    sendJson(res, { ok: false, message: "文件不存在" }, 404);
    return;
  }
  const headers = { "Content-Type": mime, "Content-Length": buf.length };
  if (downloadName) {
    headers["Content-Disposition"] = "attachment; filename*=UTF-8''" + encodeURIComponent(downloadName);
  }
  res.writeHead(200, headers);
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(Buffer.concat(chunks)));
  });
}

/** 当前签署目标的预览流（仅 PDF：浏览器用 pdf.js 渲染） */
function sendPreview(res, file) {
  if (!file || !fs.existsSync(file)) {
    sendJson(res, { ok: false, message: "当前无载入文件" }, 404);
    return;
  }
  if (isOfd(file)) {
    sendJson(res, { ok: false, message: OFD_MSG }, 415);
    return;
  }
  sendFile(res, file, "application/pdf");
}

async function handleUpload(req, res) {
  const name0 = safeName(req.headers["x-filename"] || "file.pdf", "file.pdf");
  if (name0.toLowerCase().endsWith(".ofd")) {
    sendJson(res, { ok: false, message: OFD_MSG }, 415);
    return;
  }
  let name = name0.toLowerCase().endsWith(".pdf") ? name0 : name0 + ".pdf";
  let dest = path.join(UPLOADS, name);
  if (fs.existsSync(dest)) {
    dest = path.join(UPLOADS, `${path.basename(name, path.extname(name))}_${Date.now()}${path.extname(name)}`);
  }
  fs.writeFileSync(dest, await readBody(req));
  CURRENT_FILE = dest;
  sendJson(res, { ok: true, path: dest, name: path.basename(dest), type: "pdf" });
}

function handleSealsRefresh(res) {
  if (!hasSkill()) {
    sendJson(res, {
      ok: false, needSkill: true,
      message: "未找到「全国电子印章互认平台」技能，请确认已安装或用 --skill-root 指定其目录",
    });
    return;
  }
  if (!hasConfig()) {
    sendJson(res, { ok: false, needConfig: true, message: "技能缺少 config.yaml，请先完成技能授权配置" });
    return;
  }
  const r = runSkill(["seal-list"]);
  const out = (r.stdout || "") + (r.stderr || "");
  try {
    fs.writeFileSync(path.join(BASE, "seal_list_raw.txt"), out, "utf8");
  } catch (e) { /* 忽略 */ }
  const seals = parseSealList(out);
  try {
    fs.writeFileSync(SEALS_JSON, JSON.stringify(seals), "utf8");
  } catch (e) { /* 忽略 */ }
  sendJson(res, {
    ok: !!seals.length,
    count: seals.length,
    seals: seals.map((s) => ({ sealType: s.sealType, name: s.name })),
    message: seals.length ? "" : "未解析到印章（请确认账号已申领印章）",
  });
}

async function handleSign(req, res) {
  const reqBody = JSON.parse((await readBody(req)).toString("utf8") || "{}");
  const filePath = reqBody.file || "";
  let data = reqBody.data || {};
  const signList = normalizeSignList(data.signList || []);
  data = Object.assign({}, data, { signList });

  if (!filePath || !signList.length) {
    const msg = "参数不完整（缺少 file 或 signList）";
    writeResult({ ok: false, source: filePath, message: msg, signList });
    sendJson(res, { ok: false, message: msg });
    return;
  }
  if (!fs.existsSync(filePath)) {
    const msg = "服务器端找不到文件: " + filePath;
    writeResult({ ok: false, source: filePath, message: msg, signList });
    sendJson(res, { ok: false, message: msg });
    return;
  }

  // 参数留档（页码 / 坐标 / 印章编号，供排障；经 maskPins 脱敏，密码不落盘）
  try {
    fs.writeFileSync(SIGN_PARAMS, JSON.stringify(maskPins(Object.assign({}, reqBody, { data })), null, 2), "utf8");
  } catch (e) { /* 忽略 */ }

  if (!hasSkill()) {
    const msg = "未找到「全国电子印章互认平台」技能（缺少 sign_client.js）";
    writeResult({ ok: false, source: filePath, needSkill: true, message: msg, signList });
    sendJson(res, { ok: false, needSkill: true, message: msg });
    return;
  }
  if (!hasConfig()) {
    const msg = "技能缺少 config.yaml，无法执行签章命令";
    writeResult({ ok: false, source: filePath, needConfig: true, message: msg, signList });
    sendJson(res, { ok: false, needConfig: true, message: msg });
    return;
  }
  if (!fs.existsSync(path.join(SKILL_ROOT, "node_modules", "sm-crypto"))) {
    const msg = "技能依赖缺失，请在技能目录执行: npm install sm-crypto form-data";
    writeResult({ ok: false, source: filePath, message: msg, signList });
    sendJson(res, { ok: false, message: msg });
    return;
  }

  const args = ["sign-commit", "--file", filePath, "--sign-list", JSON.stringify(signList)];
  if (String(data.flag == null ? "0" : data.flag) === "1") args.push("--flag", "1");

  let r;
  try {
    r = runSkill(args);
  } catch (e) {
    if (e.code === "ETIMEDOUT") {
      const msg = "签章命令执行超时（>" + SIGN_TIMEOUT / 1000 + "s）";
      writeResult({ ok: false, source: filePath, message: msg, signList });
      sendJson(res, { ok: false, message: msg });
      return;
    }
    throw e;
  }

  const out = (r.stdout || "") + (r.stderr ? "\n" + r.stderr : "");
  let m = out.match(/signFileUrl"\s*:\s*"([^"]+)"/);
  if (!m) m = out.match(/signFileUrl['"]?\s*[:=]\s*['"]?([^\s'",]+)/);
  if (!m) {
    const tail = (r.stdout || "").slice(-1500) + "\n--- STDERR tail ---\n" + (r.stderr || "").slice(-3500);
    const msg = "签章命令未返回结果 (exit=" + r.returncode + ")";
    writeResult({ ok: false, source: filePath, exit: r.returncode, message: msg, raw: tail, signList });
    sendJson(res, { ok: false, exit: r.returncode, message: msg, raw: tail });
    return;
  }
  const url = m[1].replace(/["',;)。]+$/, "");

  // 下载已签章文件（保留源扩展名：PDF → _已签章.pdf）
  const suffix = path.extname(filePath).toLowerCase() || ".pdf";
  const orig = path.basename(filePath, path.extname(filePath));
  let dest = path.join(OUTPUTS, orig + "_已签章" + suffix);
  let n = 1;
  while (fs.existsSync(dest)) {
    dest = path.join(OUTPUTS, `${orig}_已签章_${n}${suffix}`);
    n++;
  }
  try {
    await downloadTo(url, dest);
  } catch (e) {
    const msg = "签署成功但下载失败: " + e.message;
    writeResult({ ok: false, url, source: filePath, message: msg, raw: out.slice(-1500), signList });
    sendJson(res, { ok: false, url, message: msg, raw: out.slice(-1500) });
    return;
  }

  // 源文件所在目录留一份带时间戳的副本（不覆盖任何已有文件）
  let savedTo = null;
  try {
    let stem = path.basename(filePath, path.extname(filePath));
    if (stem.endsWith("_已签章")) stem = stem.slice(0, -"_已签章".length);
    const d = new Date();
    const p2 = (x) => String(x).padStart(2, "0");
    const ts = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
    const cand = path.join(path.dirname(filePath), `${stem}_已签章_${ts}${suffix}`);
    fs.copyFileSync(dest, cand);
    savedTo = cand;
  } catch (e) {
    savedTo = null;
  }
  if (savedTo) revealInFileManager(savedTo);

  const result = writeResult({
    ok: true, source: filePath, output: dest, outputName: path.basename(dest),
    savedTo, url, signList,
  });
  const sealsUsed = Array.from(new Set(signList.map((s) => String(s.sealType || "")))).sort();
  process.stdout.write(`SIGN OK source=${filePath} output=${path.basename(dest)} seals=${sealsUsed.join(",")}\n`);
  sendJson(res, {
    ok: true, output: dest, outputName: path.basename(dest), savedTo, url, result,
  });
}

async function route(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  const pathname = url.pathname;

  if (req.method === "GET") {
    if (pathname === "/" || pathname === "/index.html") {
      sendFile(res, path.join(BASE, "index.html"), "text/html; charset=utf-8");
      return;
    }
    if (pathname === "/api/ping") {
      sendJson(res, {
        ok: true, bridge: true, hasSkill: hasSkill(), hasConfig: hasConfig(),
        skillRoot: SKILL_ROOT, node: NODE, preload: preloadInfo(),
      });
      return;
    }
    if (pathname === "/api/preload") {
      if (!preloadInfo()) sendJson(res, { ok: false, message: "未指定预载文件" }, 404);
      else sendPreview(res, PRELOAD_FILE);
      return;
    }
    if (pathname === "/api/preview") {
      sendPreview(res, CURRENT_FILE);
      return;
    }
    if (pathname === "/api/seals") {
      try {
        const data = JSON.parse(fs.readFileSync(SEALS_JSON, "utf8"));
        sendJson(res, Array.isArray(data) ? data : (data.seals || []));
      } catch (e) {
        sendJson(res, []);
      }
      return;
    }
    if (pathname === "/api/result") {
      try {
        sendJson(res, JSON.parse(fs.readFileSync(LAST_RESULT, "utf8")));
      } catch (e) {
        sendJson(res, { ok: false, message: "尚无签署记录" });
      }
      return;
    }
    if (pathname.startsWith("/api/output/")) {
      const name = safeName(pathname.slice("/api/output/".length));
      sendFile(res, path.join(OUTPUTS, name), "application/pdf", name);
      return;
    }
    sendJson(res, { ok: false, message: "not found" }, 404);
    return;
  }

  if (req.method === "POST") {
    if (pathname === "/api/upload") return handleUpload(req, res);
    if (pathname === "/api/seals/refresh") return handleSealsRefresh(res);
    if (pathname === "/api/sign") return handleSign(req, res);
    sendJson(res, { ok: false, message: "not found" }, 404);
    return;
  }

  sendJson(res, { ok: false, message: "method not allowed" }, 405);
}

/* ------------------------------ 启动 ------------------------------ */

function main() {
  for (const d of [UPLOADS, OUTPUTS]) {
    try {
      fs.mkdirSync(d, { recursive: true });
    } catch (e) { /* 忽略 */ }
  }

  const server = http.createServer((req, res) => {
    process.stdout.write(`[bridge] ${req.method} ${req.url}\n`);
    route(req, res).catch((e) => {
      sendJson(res, { ok: false, message: "桥接服务异常: " + e.message }, 500);
    });
  });

  const start = Number(argValue("--port")) || PORT_START;
  let port = start;

  const tryListen = (p) => {
    server.once("error", (err) => {
      if (err.code === "EADDRINUSE" && p < PORT_END) {
        tryListen(p + 1);
      } else {
        process.stderr.write("BRIDGE FAILED " + err.message + "\n");
        process.exit(1);
      }
    });
    server.listen(p, "127.0.0.1", () => {
      port = p;
      process.stdout.write(`BRIDGE READY port=${port}\n`);
      process.stdout.write(`[bridge] skillRoot=${SKILL_ROOT}\n`);
      process.stdout.write(`[bridge] node=${NODE}\n`);
      if (PRELOAD_FILE) process.stdout.write(`[bridge] preload=${PRELOAD_FILE}\n`);
      if (process.argv.includes("--open")) openBrowser(`http://127.0.0.1:${port}/`);
    });
  };
  tryListen(start);
}

main();
