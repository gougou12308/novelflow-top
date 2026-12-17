# NovelFlow · 小说分销平台

推广者在独立站选书，拿到自己的短链和推广码。读者通过这些入口进入 NovelFlow 后，系统根据归因报表计算推广者的分成。推广者可以按书查收益、申请提现，运营可以追溯每笔收入的来源。

**这份仓库记录了 novelflow.top 实际跑过的业务。** 2026 年 12 月 17 日核对时，主站可以选书、查看历史链接和收益、申请提现。新建推广链接、推广码、二维码和视频生成仍然关闭。

[看一笔收入怎么算](#一笔收入怎么算) · [运行示例](#运行示例) · [查业务流程和代码](docs/flow.md) · [核对版本来源](docs/baseline.md)

## 从选书到提现

```mermaid
flowchart LR
    A[推广者选书] --> B[书城分配 Link 和 Code]
    B --> C[记录推广者和书籍]
    B --> D[读者进入 App]
    D --> E[北斗归因日报]
    C --> F[按日期、渠道和标识匹配]
    E --> F
    F --> G[计算每日分成]
    G --> H[推广者查收益并申请提现]
    H --> I[运营审核]
```

上图展示发链开放时的流程。书城负责提供封面、书名和简介，阅读与付费发生在 App 内。推广者绑定 App 用户 ID 后可以领取对应的会员权益。**绑定 ID 解决的是奖励发给谁，Link 和 Code 解决的是推广收入算给谁。**

## 一笔收入怎么算

假设同一天、同一本书的 Link 归因收入为 8 美元，Code 归因收入为 2 美元。这两项来自报表中不同的归因记录。示例账号适用 80% 分成，没有历史结转、奖励和人工调账。

| 推广者看到的金额 | 计算方式 | 美元 |
| --- | --- | ---: |
| 归因收入 | 8 + 2 | 10.00 |
| 推广分成 | 10 × 80% | 8.00 |
| 审核中的提现 | 已申请，暂时冻结 | 3.00 |
| **可用余额** | 8 − 3 | **5.00** |

报表按北京时间默认查到昨天，后续收入可能补到较早的归因日期。因此，最近一次推广日期没变，累计分成也可能增加。老账号还要按各自的结转记录计算，不能直接把历史总收入乘以 80%。

## 运行示例

需要 Node.js 22 或 24、Python 3.12 和 Bash。在仓库根目录运行以下命令。示例使用模拟数据，无需生产账号，也不会发链、发奖或打款。

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r automation/requirements.txt
python scripts/demo.py
```

示例会调用实际的归因汇总和钱包计算代码，分别核对主站与后台的结果。运行全部检查还需要安装主站依赖。

```bash
npm --prefix dashboard ci --ignore-scripts --no-audit --no-fund
bash scripts/check.sh
```

## 从哪里读代码

| 想了解的问题 | 入口 |
| --- | --- |
| 推广者怎么选书、绑定账号、查看已有链接？ | [主站](dashboard/index.html) · [书籍详情](dashboard/api/books/detail.js) · [账号绑定](dashboard/api/rewards.js) |
| 怎么把书、推广者和短链对应起来？ | [分配 Code 和 Link](dashboard/api/confirm.js) · [主站开关](dashboard/runtime/server.cjs) |
| 北斗数据迟到或历史数据变化怎么办？ | [拉取与回补](automation/unified_funnel_data.py) · [匹配和汇总](automation/pipeline_unified_push.py) |
| 同一条记录会不会重复计佣？ | [收入归属和冲突检查](dashboard/api/_lib/income-ledger.js) · [分成与钱包](dashboard/api/_lib/commission-policy.js) |
| 提现申请怎么审核？ | [用户申请](dashboard/api/withdrawals.js) · [运营审核](admin/api/admin-withdrawals.js) · [管理页面](admin/index.html) |

## 复用到新产品

现有实现覆盖小说分销。接入短剧时，选剧、剧集落地和订单归因需要对接对应产品。各国充值面板、币种和退款规则也需要单独确定。建议先用一笔可追溯的测试订单，核对推广入口、归因金额、分成和提现四处的数字。

本仓库用于内部交接和开发，提交只触发代码检查。线上部署和报表发布仍由原有系统负责。生产密钥、推广明细和钱包数据均不随仓库分发。
