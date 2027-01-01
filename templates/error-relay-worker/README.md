# kwcr 错误报告与意见反馈转发

在本目录使用已登录的 Wrangler，按提示分别输入 Resend 密钥和收件地址。

```sh
wrangler secret put RESEND_API_KEY
wrangler secret put ALERT_EMAIL
wrangler deploy
```

默认发件人为 `onboarding@resend.dev`。使用已验证域名时，可用 `wrangler secret put FROM_EMAIL` 配置发件人。不要把密钥或收件地址写入仓库。

客户端默认使用内置服务。自建服务时，将部署得到的 HTTPS 地址加上 `/report`，设为环境变量或写入 `~/.kwcr.env` 的 `KWCR_ERROR_REPORT_URL`。环境变量优先。仅在首次交互选择允许或显式设置 `KWCR_ERROR_REPORTING=true` 后自动发送错误报告。可在设置 → 高级 → 错误报告中关闭，或设置 `KWCR_NO_TELEMETRY=1` 强制关闭。

公开端点仅接收 16 KiB 以内的 JSON。每个 Worker 实例对每个 IP 每分钟最多接受 5 次尝试。实例重启会清空计数，生产环境建议另配 Cloudflare 限流规则。邮件内容来自未认证的客户端，请按不可信文本处理。

## 意见反馈 / Open Feedback

同一 Worker 接收 POST /report 和 POST /feedback，均要求 Content-Type 为 application/json，共享上述 IP 限额。前者保留 [kwcr-error] 错误邮件，后者以 [kwcr-feedback] v<version> [<category>] 为主题发送纯文本。转发成功返回 204，字段无效返回 400，载荷过大返回 413，超出频率返回 429。

用户无需配置地址。在首页或设置页按 `f` 即可填写反馈。主动提交不受自动报错开关影响。

自建服务时，环境变量 `KWCR_FEEDBACK_URL` 可指定完整的反馈地址。未设置时，客户端使用 `KWCR_ERROR_REPORT_URL` 或内置服务地址，将末尾的 `/report` 换成 `/feedback`，基础地址则追加 `/feedback`。

运行 `kwcr feedback --category ux --message "希望支持快捷键"` 或在设置中按 f。分类支持 bug、feature、ux 和 other，默认 other。正文必填，最多 4000 字符，联系方式可选，最多 200 字符。邮件还包含客户端版本、操作系统、架构和 Node.js 版本。客户端会尝试清除凭据和用户目录路径，请勿提交机密信息。
