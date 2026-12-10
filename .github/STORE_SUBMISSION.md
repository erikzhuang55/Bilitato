# 浏览器扩展商店提审

在 GitHub Actions 打开 **Submit to browser stores**，从 `main` 运行，填写已公开的 Release 标签并选择商店。默认只校验 Release 附件、SHA-256 和 `manifest.json` 版本号，不使用商店凭证。取消勾选「只验包」后，三个商店并行提审，采用各商店的常规审核和上架流程。

## 一次性配置

在仓库的 **Settings → Environments** 创建下列环境。ID 按表放入环境变量或密钥，发布凭证只放入对应环境的 Secrets。

| Environment | Variables | Secrets |
| --- | --- | --- |
| `chrome-web-store` | `CWS_PUBLISHER_ID`、`CWS_WIF_PROVIDER`、`CWS_SERVICE_ACCOUNT_EMAIL` | 迁移期间保留 `CWS_SERVICE_ACCOUNT_JSON` |
| `edge-add-ons` | `EDGE_PRODUCT_ID` | `EDGE_CLIENT_ID`、`EDGE_API_KEY` |
| `firefox-add-ons` | 无 | `AMO_API_KEY`、`AMO_API_SECRET` |

- Chrome 使用注册在开发者后台的服务账号。设置 `CWS_WIF_PROVIDER` 后，工作流通过 OIDC 获取短期令牌。迁移期间该变量留空时，正式发布继续使用既有的服务账号密钥。 [Google 服务账号配置](https://developer.chrome.com/docs/webstore/service-accounts)
- Edge 在 Partner Center 的 **Publish API** 获取 Client ID 和 API Key。Product ID 是扩展概览页的 GUID。 [Microsoft 发布接口配置](https://learn.microsoft.com/en-us/microsoft-edge/extensions-chromium/publish/api/using-addons-api?tabs=v1-1)
- Firefox 在 AMO 获取一对 API 凭证。工作流会同时提交发布包、审核源码包和已确认的 GitHub Release Note。 [Mozilla API 凭证](https://addons.mozilla.org/developers/addon/api/key/)

## 配置 Chrome OIDC

用有权限管理 Google Cloud 项目的账号打开 Cloud Shell，把 `PROJECT_ID` 和 `SERVICE_ACCOUNT` 换成 Chrome 发布服务账号所属项目和邮箱，然后运行下面的命令。此配置只接受 Bilitato 的 `main` 分支、手动提审工作流和 `chrome-web-store` 环境。 [Google OIDC 配置指南](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines#github-actions)

```bash
PROJECT_ID='填写服务账号所在项目的 ID'
SERVICE_ACCOUNT='填写已在 Chrome 商店关联的服务账号邮箱'
POOL='bilitato-store-ci'
PROVIDER='github-releases'

configure_bilitato_oidc() {
  gcloud services enable iam.googleapis.com sts.googleapis.com iamcredentials.googleapis.com \
    chromewebstore.googleapis.com --project="$PROJECT_ID" || return
  PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)') || return
  gcloud iam workload-identity-pools create "$POOL" --project="$PROJECT_ID" \
    --location=global --display-name='Bilitato store CI' || return
  gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" --project="$PROJECT_ID" \
    --location=global --workload-identity-pool="$POOL" --issuer-uri='https://token.actions.githubusercontent.com' \
    --attribute-mapping='google.subject=assertion.sub,attribute.repository_id=assertion.repository_id' \
    --attribute-condition="assertion.repository_owner_id == '175922581' && assertion.repository_id == '1171946984' && assertion.ref == 'refs/heads/main' && assertion.workflow_ref == 'erikzhuang55/Bilitato/.github/workflows/submit-store-release.yml@refs/heads/main' && assertion.environment == 'chrome-web-store' && assertion.event_name == 'workflow_dispatch'" || return
  gcloud iam service-accounts add-iam-policy-binding "$SERVICE_ACCOUNT" --project="$PROJECT_ID" \
    --role='roles/iam.workloadIdentityUser' \
    --member="principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL/attribute.repository_id/1171946984" || return
  printf 'CWS_WIF_PROVIDER=projects/%s/locations/global/workloadIdentityPools/%s/providers/%s\n' \
    "$PROJECT_NUMBER" "$POOL" "$PROVIDER"
  printf 'CWS_SERVICE_ACCOUNT_EMAIL=%s\n' "$SERVICE_ACCOUNT"
}
configure_bilitato_oidc
```

将输出的两个值填入 `chrome-web-store` 的环境变量。运行工作流时保留「只验包」，勾选 Chrome 和「只读验证 Chrome OIDC」。通过后再删除旧的 `CWS_SERVICE_ACCOUNT_JSON`，撤销对应的 Google 私钥，并移除仅供旧密钥流程使用的 IAM 角色。

## 重试

优先使用 **Re-run failed jobs**，或重新运行工作流时只勾选失败的商店。Chrome 和 Firefox 在提交前会核对该版本是否已经存在。Edge 的接口无法查询当前审核对应的版本。若返回 `InProgressSubmission`，先到 Partner Center 确认在审的是哪一个版本，再决定是否重跑。工作流提交成功代表商店接受了请求，上线状态以商店为准。
