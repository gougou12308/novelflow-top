<p align="center">
  <img src="docs/assets/novelflow.png" width="100%" alt="NovelFlow · 小说分销与收益结算">
</p>

<p align="center">
  <strong>一本书，两个推广入口，一份能对得上的账。</strong>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a>　·　<a href="docs/flow.md">业务流程</a>　·　<a href="#源码导览">源码导览</a>　·　<a href="docs/baseline.md">版本说明</a>
</p>

NovelFlow 是一套面向海外小说推广者的 CPS 分销系统。推广者在独立站选书，用短链（Link）或推广码（Code）分享给读者。读者在 App 内付费后，系统按北斗报表核算分成。推广者能按书查收益，运营能从提现申请追溯到每天的归因明细。

## 一笔收入如何结算

假设同一本书的短链带来 **8 美元**，推广码带来 **2 美元**。按 80% 分成，推广者赚到 8 美元。其中 3 美元正在提现审核，剩余 **5 美元**可用。

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/commission-mobile.png">
  <img src="docs/assets/commission.png" width="100%" alt="模拟结算。Link 8 美元和 Code 2 美元合计 10 美元，推广者分得 8 美元，扣除审核中的 3 美元，余额为 5 美元。">
</picture>

图中的数字来自[可运行的示例](scripts/demo.py)。它把两条模拟报表记录交给真实的归因和钱包代码，分别计算主站与后台的结果。任何一边算错，示例都会报错。

## 快速开始

用 Node.js 22 或 24、Python 3.12 和 Bash，在仓库根目录运行。无需生产账号或数据库。

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r automation/requirements.txt
python scripts/demo.py
```

预期输出

```text
模拟数据 · 同一本书 · Link $8.00 + Code $2.00
归因收入 $10.00 → 推广者分成 $8.00 → 提现审核中 $3.00 → 可用余额 $5.00
主站和管理后台计算结果一致。
```

<details>
<summary><strong>运行完整测试</strong></summary>

保持虚拟环境已激活，安装主站依赖后运行检查。

```bash
npm --prefix dashboard ci --ignore-scripts --no-audit --no-fund
bash scripts/check.sh
```

检查覆盖主站、管理后台、数据任务和上面的分成示例。普通克隆缺少私有历史快照，会跳过一项历史比对。[查看快照要求](docs/baseline.md#验证记录) · [查看最近的检查结果](https://github.com/gougou12308/novelflow-top/actions/workflows/check.yml)

</details>

## 源码导览

| 模块 | 负责什么 | 关键代码 |
| --- | --- | --- |
| [推广者主站](dashboard/index.html) | 选书、绑定会员、管理短链和推广码 | [书城](dashboard/api/books/search.js) · [绑定](dashboard/api/rewards.js) · [发链](dashboard/api/confirm.js) |
| [归因任务](automation) | 从北斗拉取日报，回补历史，匹配推广者 | [拉取](automation/unified_funnel_data.py) · [归属](automation/pipeline_unified_push.py) |
| [收益账本](dashboard/api/_lib/income-ledger.js) | 核对重复归属，逐日计算佣金和余额 | [分成](dashboard/api/_lib/commission-policy.js) · [提现](dashboard/api/withdrawals.js) |
| [管理后台](admin/index.html) | 追溯收入来源、核对钱包、审批提现 | [查账](admin/api/admin-user-wallet.js) · [审核](admin/api/admin-withdrawals.js) |

## 三个容易算错的地方

**同一本书，多人推广，收入归谁？**  
书籍 ID 只能确定推广了哪本书。系统还要看渠道类型和对应的 Link ID 或 Code，找到当时的推广记录。两个账号同时认领同一入口时，账本标记冲突，等待核对。

**没有新增读者，为什么上个月的收益还会变？**  
北斗按首次归因日期汇总。老读者今天付费，收入可能记回上个月。原定时任务每两小时回看最近 90 天，每天再从 2026 年 2 月 1 日起回补历史。[查看对账步骤](docs/flow.md#遇到收益没动时)

**为什么历史总收入乘以 80% 和余额对不上？**  
分成按账号生效日期逐日计算，钱包还会计入历史结转、奖励和调整，再扣除已批准及审核中的提现。示例只演示新分成规则下的一天。

---

**版本范围**　这份源码基于 2026 年 12 月核对的线上版本。主站默认保留选书、旧链接、收益查询和提现，关闭新建链接、推广码、二维码和视频生成。仓库提交只运行检查，不部署到生产环境。

[版本来源](docs/baseline.md) · [业务与对账](docs/flow.md) · [接入短剧前要确认的事项](docs/flow.md#复用到短剧分销)
