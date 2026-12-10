# 浏览器扩展商店提审

在 GitHub Actions 打开 **Submit to browser stores**，从 `main` 运行，填写已公开的 Release 标签并选择商店。默认只校验 Release 附件、SHA-256 和 `manifest.json` 版本号，不使用商店凭证。取消勾选「只验包」后，三个商店并行提审，采用各商店的常规审核和上架流程。

## 一次性配置

在仓库的 **Settings → Environments** 创建下列环境。ID 按表放入环境变量或密钥，发布凭证只放入对应环境的 Secrets。

| Environment | Variables | Secrets |
| --- | --- | --- |
| `chrome-web-store` | `CWS_PUBLISHER_ID` | `CWS_SERVICE_ACCOUNT_JSON` |
| `edge-add-ons` | `EDGE_PRODUCT_ID` | `EDGE_CLIENT_ID`、`EDGE_API_KEY` |
| `firefox-add-ons` | 无 | `AMO_API_KEY`、`AMO_API_SECRET` |

- Chrome 使用注册在开发者后台的服务账号。为其启用 Chrome Web Store API 和 IAM Service Account Credentials API，并在该服务账号上授予自身 `roles/iam.serviceAccountTokenCreator`，供 Actions 生成带 `chromewebstore` 范围的短期访问令牌。把服务账号密钥 JSON 整份存进环境 Secret。 [Google 服务账号配置](https://developer.chrome.com/docs/webstore/service-accounts)
- Edge 在 Partner Center 的 **Publish API** 获取 Client ID 和 API Key。Product ID 是扩展概览页的 GUID。 [Microsoft 发布接口配置](https://learn.microsoft.com/en-us/microsoft-edge/extensions-chromium/publish/api/using-addons-api?tabs=v1-1)
- Firefox 在 AMO 获取一对 API 凭证。工作流会同时提交发布包、审核源码包和已确认的 GitHub Release Note。 [Mozilla API 凭证](https://addons.mozilla.org/developers/addon/api/key/)

## 重试

优先使用 **Re-run failed jobs**，或重新运行工作流时只勾选失败的商店。Chrome 和 Firefox 在提交前会核对该版本是否已经存在。Edge 的接口无法查询当前审核对应的版本。若返回 `InProgressSubmission`，先到 Partner Center 确认在审的是哪一个版本，再决定是否重跑。工作流提交成功代表商店接受了请求，上线状态以商店为准。
