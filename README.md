# MyUrls-Workers

[CareyWang/MyUrls](https://github.com/CareyWang/MyUrls) 短链接 Cloudflare Workers & Cloudflare Pages 版本

支持 **订阅转换前端** [CareyWang/sub-web](https://github.com/CareyWang/sub-web) 使用

## 技术栈

### 前端

- **Vue.js 2.6.11** - 渐进式 JavaScript 框架
- **Element UI 2.13.0** - 基于 Vue 的组件库

### 后端

- **Cloudflare Pages** - 静态网站托管服务
- **Cloudflare Workers** - Serverless 计算平台
- **Cloudflare KV** - 键值存储数据库

## 部署方法 (Pages 和 Workers 任选一个)

### Cloudflare Pages

1. Fork 本仓库
2. 在 Cloudflare Pages 中创建新项目
   - 连接到您的 GitHub 仓库
   - 构建设置：构建命令不需要，输出目录 `/`
3. 创建 KV 命名空间

![1738067979664](https://github.com/user-attachments/assets/ae96e948-0148-4bd6-bb19-4a0a53b6f229)
![e16e83362b97668fba0d9ec1e100585](https://github.com/user-attachments/assets/2f9ddec3-6ad0-4a11-a1b7-d2c5287ecfb6)

   - 在 Cloudflare 控制台创建 KV 命名空间，命名为 "`LINKS`"
   - 在 Pages 项目设置中绑定 KV：变量名 `LINKS`，选择刚创建的命名空间

![fe25d11f7ca80cd4ea987d069c81f3f](https://github.com/user-attachments/assets/b15b2b50-b8c5-4ce1-a789-184c022709a6)

4. 绑定 KV 后重新部署一次即可使用（Pages 必须重新部署，否则无法使用 KV 空间）

![49f211b9addcf51a324e8ec6e0f0965](https://github.com/user-attachments/assets/63b64cfa-9d2d-4a64-a2f5-8f1403f6d0d6)

### Cloudflare Workers

1. 打开 [_workers.js](https://github.com/xd88dx/MyUrls-Workers/blob/main/_workers.js) 文件，复制全部内容
2. 创建 Cloudflare Workers，点击编辑代码，粘贴至代码框内
3. 创建 KV 命名空间并绑定：变量名 `LINKS`，选择刚创建的命名空间（截图同上）
4. 完成部署后即可使用。根路径首页默认回源上游演示页，Fork 后建议把 `_workers.js` 顶部的 `HOME_URL` 改成自己的 Pages 域名

## API 说明

### 创建短链接

- 端点：`POST /short`（也支持 `GET /short?longUrl=...&shortKey=...`）
- 请求体兼容 JSON / `x-www-form-urlencoded` / `multipart/form-data` / 纯文本：

  ```json
  {
    "longUrl": "Base64编码的长链接（也接受明文 http/https 链接）",
    "shortKey": "可选的自定义后缀"
  }
  ```

- 成功响应（HTTP 200）：

  ```json
  {
    "Code": 1,
    "Message": "URL stored successfully",
    "ShortUrl": "https://你的域名/abc1234",
    "LongUrl": "https://example.com/very/long/url",
    "ShortKey": "abc1234"
  }
  ```

- 业务失败（HTTP 200，`Code: 201`，`Message` 说明原因）：长链接缺失/非法、自定义后缀不合法或已存在等。方法不支持返回 405，KV 未绑定返回 `Code: 500`。
- 规则：
  - 长链接只允许 http/https、不带账号密码、最长 8192 字符；Base64 按 UTF-8 解码，兼容 URL-safe 与缺失填充，中文链接可正常使用。
  - 自定义后缀 1-64 位字母/数字/`-`/`_`，不能用 `short` 等保留字；留空生成 7 位随机后缀（查重不覆盖已有链接）。
  - 短链接创建后不可修改；跳转为 301 并带一小时缓存，在 KV 控制台手动改值后最多一小时全网生效。

### 跳转

- `GET /<短码>` 返回 301 跳转到长链接；不存在或已失效返回 404。

### 可选：创建口令

默认任何人都能创建短链接。想限制时，在 Pages/Workers 设置里加环境变量 `CREATE_TOKEN`（任意长随机字符串），之后创建请求必须带请求头 `X-Api-Token: <口令>` 或 `Authorization: Bearer <口令>`，否则返回 401。注意 sub-web 等第三方前端不会带口令，启用后它们将无法创建；自带首页可通过 `/?token=<口令>` 首次带入并存本地，之后自动携带。

公开部署还建议在 Cloudflare 控制台给 `/short` 配置速率限制规则，防止被滥用刷量。

## 本地测试

```bash
node --test
```

测试使用 mock KV 与内网目标地址，不发外网请求，覆盖 Pages 创建/跳转与 Workers 单文件版主要路径。

## 更新记录

见 [CHANGELOG.md](CHANGELOG.md)。
