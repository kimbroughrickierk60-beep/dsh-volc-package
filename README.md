# dsh-volc-package — 火山方舟套餐余额

DeepSeek Harness（DSH Go 手机 App）原生插件：在输入框上方显示火山方舟 **AI 节省计划套餐余额**、免费 token 与账户余额。

## 装什么

- `package.json` — 插件清单：输入框上方「套餐余额」状态条 + 点击后的详情面板
- `cordis.patch.yml` — 注册到 DSH 引擎
- `lib/index.js` — 查询火山引擎账单/余额的代码

## 安装

```bash
git clone --depth 1 https://github.com/kimbroughrickierk60-beep/dsh-volc-package.git /tmp/dsh-volc-package
dsh plugin --profile web add /tmp/dsh-volc-package
```

装好后输入框上方会出现「套餐余额」状态条，点开能看剩余额度、已用进度、免费 token、有效期和账户余额。没出现就在 App 的「引擎」页重启引擎。

## 配置凭据

在 DSH 凭据里配置火山引擎只读子用户的 AccessKey（引用名固定为下面两个）：

| 引用名 | 内容 |
|---|---|
| `VOLC_BALANCE_AK` | AccessKey ID |
| `VOLC_BALANCE_SK` | AccessKey Secret |

子用户需要这些只读权限：

- `billing:QueryBalanceAcct` — 账户余额
- `billing:ListBillDetail` — 节省计划抵扣明细（用来算套餐余额）
- `billing:ListResourcePackages` — 免费 token 资源包余量

## 数据来源

- **套餐余额** = 总额 − 该节省计划实例在账单里的已抵扣金额（`SavingPlanDeductionDiscountAmount`），按账单估算，有几到十几分钟延迟。
- **免费 token** 来自资源包余量。
- 套餐实例 ID、总额、开始月份、到期时间在 `lib/index.js` 顶部的 `PLAN` 里；换套餐或续费后改这几项。
- 面板每 60 秒自动刷新一次，也能手动点「刷新」。

## 限制

- 只在 DSH Go 手机 App（dsh-go 原生插件）里显示；网页版 DSH 没有这个界面。
- 凭据只在 DSH 凭据里，不在本仓库。
