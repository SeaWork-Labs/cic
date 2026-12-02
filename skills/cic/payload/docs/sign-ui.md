# 方式 1：可视化页面签章

## 1. 概述

提供**本地 HTML 签署界面**：选择印章 → 拖拽定位 → 输入密码 → 确认签署。密码只在本机流转。

| 文件 | 作用 |
|---|---|
| `seal-sign-ui/index.html` | 签署界面（pdf.js 渲染预览） |
| `seal-sign-ui/bridge.js` | 本地桥接服务（Node 内置 http） |

**仅支持 PDF**。OFD / 视频 / 图片等一律走方式 2。

## 2. 启动命令

```bash
<node> "<技能目录>/seal-sign-ui/bridge.js" --file "<文件绝对路径>" --exit-after-sign --skill-root "<技能目录>"
```

- **禁止传 `--open`**（会唤起系统默认浏览器）
- 浏览器白名单（硬约束）：

| 优先级 | 浏览器 | 打开方式 |
|---|---|---|
| 1（默认） | SeaWork 内置面板 | `present_files http://127.0.0.1:<port>/` |
| 2 | Microsoft Edge | 绝对路径启动 |
| 3 | Google Chrome | 绝对路径启动 |

禁止：系统默认浏览器、IE、Firefox、360 系、QQ、搜狗等。

## 3. 锚点补丁（ANCHOR-FIX-v1）

**判定**（两级缺一不可）：

1. 磁盘：`grep -c ANCHOR-FIX-v1 seal-sign-ui/index.html` = `1`
2. 运行时：`curl -s http://127.0.0.1:<port>/ | grep -c ANCHOR-FIX-v1` = `1`

- **含补丁** → 界面自动换算，**所见即所得**，禁止要求用户补偿
- **不含补丁** → 按「方式 2·第 3 节」表逐章型告知补偿量（往左挪 ΔX、往下挪 ΔY）

## 4. 交付结果

1. 读取 `seal-sign-ui/last_result.json`
2. **禁止**对已签章文件调用 `verify`、渲染、打开预览
3. 以表格回报：保存位置（绝对路径）、状态、每枚印章编号/位置/页码

## 5. 桥接 API 端点

| 端点 | 作用 |
|---|---|
| `GET /api/ping` | 健康检查、配置状态 |
| `GET /api/preload` | 预载文件字节流 |
| `GET /api/preview` | 当前签署目标预览流 |
| `GET /api/seals` | 印章列表 |
| `POST /api/seals/refresh` | 刷新印章列表 |
| `POST /api/upload` | 界面上传 PDF |
| `POST /api/sign` | 执行签章 |
| `GET /api/result` | 最近签署结果 |
| `GET /api/output/<name>` | 下载已签章文件 |

> 核心端点为 `ping` / `seals` / `sign` / `result`，其余为辅助。

## 6. 能力边界

- 只支持 PDF；OFD 返回 415 提示改用方式 2
- 密码在落盘前被 `maskPins()` 替换为 `***`，日志不含密码
- 技能重导入会覆盖 `seal-sign-ui/`，恢复时务必确认 `index.html` 含 `ANCHOR-FIX-v1`