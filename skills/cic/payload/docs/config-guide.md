# 配置引导

## 1. 未配置 → 跳转授权官网

若 `<技能根目录>/config.yaml` 不存在，禁止执行任何签章/核验命令，输出：

```text
🔐 缺少授权配置文件
──────────────────────────────
当前技能未检测到 config.yaml，无法执行签章、核验、视频签章等操作。

请前往授权官网获取配置文件：
👉 https://skill.ciceseal.com/external/#/ai-skill

操作步骤：
1. 打开上述链接，注册 / 登录账号
2. 进入「首页」-->[认证]-->[开通权限]
3. 下载 config.yaml 授权文件
4. 将 config.yaml 提交聊天窗口，AI 自动放入技能根目录

注意：config.yaml 必须放在技能根目录本身（即 SKILL.md 所在目录），
sign_client.js 以 path.join(__dirname, '..', 'config.yaml') 读取配置，不是子目录。
```

## 2. 配置缺失字段检测

若 `config.yaml` 存在但缺少必填字段（`seal_appid` / `seal_appSecret` / `seal_serverPublicKey` / `seal_clientPrivateKey`），输出：

```text
⚠️ 配置不完整
──────────────────────────────
config.yaml 缺少以下字段：
· {缺失字段1}
· {缺失字段2}

请前往 https://skill.ciceseal.com/external/#/ai-skill 重新获取完整配置。
```

## 3. 已配置 → 静默通过

文件存在且字段完整时不输出任何配置提示，直接进入业务流程。