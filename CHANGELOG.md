# Changelog

本项目所有重要变更记录于此，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [Unreleased]

### 安全

- 长链接只允许 http/https 且不带账号密码，拒绝非 http/https 协议与损坏链接存入短链；跳转时对存量坏值同样拦截。
- 随机短码改用密码学随机并查重重试，不再静默覆盖撞上的已有短链接。
- 自定义后缀校验：1-64 位字母/数字/`-`/`_`，拒绝保留字（如 `short`）与带斜杠等建了也访问不到的后缀。
- 长链接长度上限 8192、请求体上限 64KB；错误响应不再回传堆栈。
- 新增可选 `CREATE_TOKEN`：设置后创建接口需带 `X-Api-Token` 或 `Authorization: Bearer`，不设置保持公开创建。
- 违规域名改为按主机名（含子域名）匹配，修复子串误杀与大写绕过；Workers 版补上同一规则。
- `ShortUrl` 域名头做合法性校验，防伪造回源头注入。

### 修复

- 中文等非 Latin-1 链接：前端 UTF-8 安全 Base64，后端按 UTF-8 还原（兼容旧 Latin-1 编码），不再抛错或存成乱码。
- Base64 兼容 URL-safe 字母表、缺失填充、GET 查询串中 `+` 变空格。
- Workers 版创建接口补齐 JSON / 表单 / 纯文本参数兼容（此前只有 Pages 版有，JSON 请求会抛错），补 OPTIONS 预检与方法限制。
- Workers 版多段路径不再误跳第一段短码；`request.cf` 缺失时不再抛错；首页回源失败有兜底页。
- Pages 跳转在 KV 未绑定时返回明确 500 提示，不再抛错白页。
- `_routes.json` 排除 `/` 与 `/index.html` 静态首页，清掉已删除的域名验证文件排除项。
- 前端：链接校验锚定协议、防重复提交、复制失败有回退与提示、自定义后缀客户端校验。

### 优化

- 跳转响应 301 带一小时缓存头，减少 KV 读取（短链接创建后不可改；KV 控制台手动改值最多一小时后全网生效）。
- CORS 预检缓存一天；创建接口响应禁缓存。
- Workers 首页回源走边缘缓存一小时。
- 前端去掉 jQuery 与 vue-clipboard2 两个依赖，改用 fetch 与 Clipboard API，少加载两个脚本。

### 文档与测试

- README 补全 API 说明、校验规则与可选口令；修正 Workers 文件链接指向本仓库。
- 新增本地测试 `tests/myurls.test.mjs`（mock KV、内网目标地址），`node --test` 运行。
