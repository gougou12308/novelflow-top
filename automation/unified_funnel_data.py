#!/usr/bin/env python3
"""
Unified Funnel Data Bridge
==========================

统一拉取 novelflow.top 社媒漏斗历史数据，解决 code-funnel 新API（2026-05-01 起）与
putreport 老API（2026-02-01 起）之间的数据源切换问题，产出统一 schema 的 CSV/JSON。

数据源分段：
- 2026-02-01 ~ 2026-04-30 : putreport（老API，snake_case，date×adid 粒度）
- 2026-05-01 ~ to_date    : socialsource-code-funnel（新API，camelCase，dt×adId 粒度）

统一 Schema（snake_case）：
    dt, ad_id, source, channel,
    pull_uv, active_uv, new_uv,
    att_active_uv, att_new_uv, att_success_rate,
    d0_income, d1_income, d3_income, d7_income, d14_income, d30_income, d90_income, dn_income,
    extra (json)

channel 推断规则：
    - 24 位 hex       → "link"
    - ≥3 位纯数字     → "code"
    - 其余            → "unknown"

用法：
    # 全量重建（2026-02-01 ~ yesterday）
    python3 unified_funnel_data.py --mode full --from 2026-02-01

    # 增量（默认，最近30天滚动覆盖 upsert）
    python3 unified_funnel_data.py

    # 指定日期范围
    python3 unified_funnel_data.py --from 2026-06-01 --to 2026-07-05

输出（默认到 ./NovelFlow_Dashboard/）：
    unified_funnel_dt_adid.csv     # 全量 dt×ad_id 明细（upsert 后）
    unified_funnel_by_adid.csv     # 按 ad_id 汇总全周期
    unified_funnel_by_date.csv     # 按日期汇总全局
    unified_funnel_metadata.json   # 元信息（分段、更新时间、字段映射说明）
"""
import argparse
import asyncio
import csv
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

# ============ 常量 ============
SHANGHAI_TZ = timezone(timedelta(hours=8))

TOKEN_URL = os.environ.get("OIDC_TOKEN_URL", "https://sts.anystories.app/connect/token")
PUTREPORT_URL = os.environ.get(
    "PUTREPORT_URL",
    "https://ad.anystories.app/api/v1/novelflowmiddlegroundmanage/putreport/putreport",
)
CODE_FUNNEL_URL = os.environ.get(
    "CODE_FUNNEL_URL",
    "https://ad.anystories.app/api/v1/novelflowmiddlegroundmanage/socialsource-code-funnel/list",
)

# 新旧数据源分界日期（分界日当天起走新API）
SWITCH_DATE = "2026-05-01"
ROLLING_DAYS = 90
FUNNEL_REQUEST_DAYS = 30
PUTREPORT_REQUEST_DAYS = 7

# 输出统一 schema 字段顺序
CSV_FIELDS = [
    "dt", "media_source", "ad_id", "source", "channel",
    "pull_uv", "active_uv", "new_uv",
    "att_active_uv", "att_new_uv", "att_success_rate",
    "d0_income", "d1_income", "d3_income", "d7_income",
    "d14_income", "d30_income", "d90_income", "dn_income",
    "extra",
]

# putreport 中 dNincome 字段映射（缺失则置 None）
D_INCOME_KEYS_PUTREPORT = [
    ("d0_income", "d0income"),
    ("d1_income", "d1income"),
    ("d3_income", "d3income"),
    ("d7_income", "d7income"),
    ("d14_income", "d14income"),
    ("d30_income", "d30income"),
    ("d90_income", "d90income"),
    ("dn_income", "d240income"),  # d180==d240 已收敛，用 d240 作为 dn 近似
]
# code-funnel 的 dNIncome（camelCase）
D_INCOME_KEYS_FUNNEL = [
    ("d0_income", "d0Income"),
    ("d1_income", "d1Income"),
    ("d3_income", "d3Income"),
    ("d7_income", "d7Income"),
    ("d14_income", "d14Income"),
    ("d30_income", "d30Income"),
    ("d90_income", "d90Income"),
    ("dn_income", "dnIncome"),
]

# putreport 保留到 extra 的字段（不参与统一核心指标）
PUTREPORT_EXTRA_FIELDS = [
    "guid", "spend", "rpspend", "copyrightcost",
    "impressions", "clicks", "linkclicks",
    "h5landingpageimpressions", "h5landingpageimpressionusernum",
    "h5landingpageclicks", "h5landingpageclickrate",
    "h5landingpagecompleteview", "h5landingpagecompleteviewusernum",
    "newinstallnum", "newinstallper", "launchusernum",
    "attributionsuccessrate",
    "cpi", "cpc", "cvr", "cvrall", "ecpm", "ipu", "ir",
    "totalincome",
    "d0", "d1re", "d2re", "d3re", "d7re", "d14re", "d30re", "d60re", "d90re",
    "d6income", "d8income", "d9income", "d10income", "d11income", "d12income",
    "d13income", "d15income", "d16income", "d17income", "d18income", "d19income",
    "d20income", "d21income", "d22income", "d23income", "d24income", "d25income",
    "d26income", "d27income", "d28income", "d29income", "d31income", "d32income",
    "d33income", "d34income", "d35income", "d45income", "d60income", "d75income",
    "d90re", "d120income", "d150income", "d180income", "d240income",
    "subnumtotal", "subrate", "subrenewunt", "subrefundcnt", "subrefundunt",
    "subrefundamt", "neworderincome", "newadsincome", "newarpu",
    "callbackcount", "callbackcountfb", "callbackcost", "callbackcostfb",
    "video3sper", "videop25per", "videop50per", "videop75per", "videop100per",
]

HEX24_RE = re.compile(r"^[0-9a-fA-F]{24}$")
DIGIT_RE = re.compile(r"^\d{3,}$")


def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Required environment variable is missing: {name}")
    return value


def token_body() -> dict[str, str]:
    return {
        "grant_type": "password",
        "username": required_env("OIDC_USERNAME"),
        "password": required_env("OIDC_PASSWORD"),
        "client_id": os.environ.get("OIDC_CLIENT_ID", "AuthClient"),
        "scope": os.environ.get(
            "OIDC_SCOPE",
            "openid profile roles email offline_access",
        ),
    }


# ============ Token 管理 ============
class TokenManager:
    def __init__(self, cache_path: str = "/tmp/oidc_token_unified.json"):
        self.cache_path = cache_path
        self._token = None
        self._expires_at = 0

    def _load_cache(self):
        try:
            if os.path.exists(self.cache_path):
                with open(self.cache_path, "r") as f:
                    d = json.load(f)
                self._token = d.get("access_token")
                self._expires_at = d.get("expires_at", 0)
        except Exception:
            self._token = None
            self._expires_at = 0

    def _save_cache(self, token: str, expires_in: int):
        self._token = token
        self._expires_at = time.time() + expires_in
        try:
            with open(self.cache_path, "w") as f:
                json.dump({"access_token": token, "expires_at": self._expires_at}, f)
        except Exception as e:
            print(f"[WARN] token 缓存写失败: {e}")

    def get_token(self) -> str:
        self._load_cache()
        # 过期前30秒提前刷新
        if self._token and time.time() < self._expires_at - 30:
            return self._token
        print("[INFO] 刷新 OIDC token ...")
        last_err = None
        for attempt in range(3):
            try:
                resp = requests.post(
                    TOKEN_URL,
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                    data=token_body(),
                    timeout=30,
                )
                if resp.status_code == 200:
                    j = resp.json()
                    token = j["access_token"]
                    expires_in = int(j.get("expires_in", 3600))
                    self._save_cache(token, expires_in)
                    print(f"[INFO] token 获取成功，有效期 {expires_in}s")
                    return token
                last_err = f"HTTP {resp.status_code}: {resp.text[:200]}"
            except Exception as e:
                last_err = str(e)
            wait = 2 ** attempt
            print(f"[WARN] token 获取失败(第{attempt+1}次)，{wait}s 后重试: {last_err}")
            time.sleep(wait)
        raise RuntimeError(f"获取 OIDC token 失败: {last_err}")


# ============ HTTP 重试 ============
def http_post(url: str, headers: dict, json_body: dict, retries: int = 3, timeout: int = 60):
    last_err = None
    for attempt in range(retries):
        try:
            resp = requests.post(url, headers=headers, json=json_body, timeout=timeout)
            if resp.status_code == 200:
                return resp.json()
            last_err = f"HTTP {resp.status_code}: {resp.text[:300]}"
        except Exception as e:
            last_err = f"{type(e).__name__}: {e}"
        wait = 2 ** attempt
        print(f"[WARN] POST {url} 失败(第{attempt+1}次)，{wait}s 后重试: {last_err}")
        time.sleep(wait)
    raise RuntimeError(f"POST {url} 最终失败: {last_err}")


# ============ 工具函数 ============
def infer_channel(ad_id: str) -> str:
    if not ad_id:
        return "unknown"
    if HEX24_RE.match(ad_id):
        return "link"
    if DIGIT_RE.match(ad_id):
        return "code"
    return "unknown"


def normalize_media_source(value: str, ad_id: str = "") -> str:
    """Normalize report labels while preserving invite/code collisions."""
    raw = str(value or "").strip()
    lowered = raw.lower().replace("_", " ").replace("-", " ")
    if raw == "邀请码" or lowered in {"invite", "invite code", "invitation code"}:
        return "invite"
    if lowered in {"code", "promotion code", "promo code"}:
        return "code"
    if lowered in {"link", "short link", "shortlink"}:
        return "link"
    inferred = infer_channel(ad_id)
    return inferred if inferred != "unknown" else (lowered.replace(" ", "_") or "unknown")


def _num(v):
    """安全转 float，None/空/缺省返回 None"""
    if v is None:
        return None
    try:
        f = float(v)
        # 把 NaN/Inf 也置 None
        if f != f or f in (float("inf"), float("-inf")):
            return None
        return f
    except (TypeError, ValueError):
        return None


# ============ putreport 拉取 ============
def fetch_putreport(token: str, date_from: str, date_to: str) -> list:
    """Read day/adid rows in bounded windows to avoid legacy report memory errors."""
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "X-OS": "web",
    }

    d_start = datetime.strptime(date_from, "%Y-%m-%d").date()
    d_end = datetime.strptime(date_to, "%Y-%m-%d").date()

    all_rows = []
    while d_start <= d_end:
        d_window_end = min(d_start + timedelta(days=PUTREPORT_REQUEST_DAYS - 1), d_end)
        m_from, m_to = d_start.isoformat(), d_window_end.isoformat()
        body = {
            "filters": {
                "productline": ["NovelFlow"],
                "mediasource": [],
                "mediasource2": ["SocialMedia"],
                "date": {"from": m_from, "to": m_to, "datesLabel": ""},
                "campaignid": [],
                "adsetid": [],
                "adid": [],
                "copywritingid": [],
            },
            "groupings": ["date", "adid"],
        }
        print(f"[putreport] 拉取 {m_from} ~ {m_to} ...")
        data = http_post(PUTREPORT_URL, headers, body, retries=3, timeout=90)
        rows = data.get("data")
        if not isinstance(rows, list):
            raise RuntimeError("Legacy report returned an invalid response")
        print(f"[putreport]   -> {len(rows)} 行")
        all_rows.extend(rows)
        d_start = d_window_end + timedelta(days=1)
    return all_rows


# ============ code-funnel 拉取 ============
def fetch_code_funnel(token: str, date_from: str, date_to: str) -> list:
    """分页拉取 code-funnel 全量 dt×ad_id 数据，pageSize=1000。"""
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    }
    all_rows = []
    seen = set()
    expected_total = None
    page = 1
    while True:
        body = {
            "from": date_from,
            "to": date_to,
            "groupings": ["dt", "media_source", "ad_id"],
            "mediaSources": [],  # 传空而非不传，避免后端 bug
            "pageIndex": page,
            "pageSize": 1000,
        }
        # 注意：根据已验证经验，mediaSources 传空或不传都可全量；此处不传
        body.pop("mediaSources", None)
        data = http_post(CODE_FUNNEL_URL, headers, body, retries=3, timeout=60)
        result = data.get("data")
        if not isinstance(result, dict) or not isinstance(result.get("list"), list):
            raise RuntimeError("Code funnel returned an invalid page")
        rows = result["list"]
        total = int(result["total"])
        if expected_total is None:
            expected_total = total
            # The report has no stable secondary sort for rows tied on metrics.
            # Keep each request on one page where a date split can achieve that.
            if 0 < len(rows) < total and date_from < date_to:
                start = datetime.fromisoformat(date_from).date()
                end = datetime.fromisoformat(date_to).date()
                middle = start + (end - start) // 2
                return (
                    fetch_code_funnel(token, date_from, middle.isoformat())
                    + fetch_code_funnel(token, (middle + timedelta(days=1)).isoformat(), date_to)
                )
        if total < 0 or total != expected_total or len(all_rows) + len(rows) > total:
            raise RuntimeError("Code funnel row count changed while paging")
        for row in rows:
            ad_id = str(row.get("adId") or "").strip()
            day = str(row.get("dt") or "").strip()
            key = (day, normalize_media_source(row.get("mediaSource"), ad_id), ad_id)
            if not ad_id or not date_from <= day <= date_to:
                raise RuntimeError(f"Code funnel returned an invalid daily asset in {date_from}–{date_to}")
            if key in seen:
                raise RuntimeError(f"Code funnel returned a duplicate daily asset on {day} ({key[1]})")
            seen.add(key)
        all_rows.extend(rows)
        print(f"[code-funnel] page {page}: +{len(rows)} 行, 累计 {len(all_rows)}/{total}")
        if len(all_rows) == total:
            break
        if not rows:
            raise RuntimeError("Code funnel ended before all rows were fetched")
        page += 1
    return all_rows


# ============ 行转换 ============
def transform_putreport_row(row: dict) -> dict | None:
    ad_id = (row.get("adid") or "").strip()
    dt = (row.get("date") or "").strip()
    if not ad_id or not dt:
        return None

    # 核心漏斗指标：putreport 没有 pullUv 的精确口径，用 h5landingpageclickusernum(H5落地页点击UV)近似
    # 若无（早期可能为0/缺失），回退 linkclicks（但经验证 2-4 月 linkclicks=0）
    pull_uv = _num(row.get("h5landingpageclickusernum"))
    if pull_uv in (None, 0):
        lc = _num(row.get("linkclicks"))
        if lc and lc > 0:
            pull_uv = lc

    active_uv = _num(row.get("newusernum"))  # 新用户数近似激活UV
    new_uv = _num(row.get("newusernum"))     # putreport 无单独新注册，复用 newusernum
    att_success_rate = _num(row.get("attributionsuccessrate"))
    # putreport 无 attActiveUv/attNewUv 字段，置 None
    att_active_uv = None
    att_new_uv = None

    income = {}
    for uni_key, src_key in D_INCOME_KEYS_PUTREPORT:
        income[uni_key] = _num(row.get(src_key))

    extra = {}
    for k in PUTREPORT_EXTRA_FIELDS:
        if k in row and row[k] is not None:
            v = _num(row[k]) if not isinstance(row[k], str) else row[k]
            if v is not None:
                extra[k] = v

    return {
        "dt": dt,
        "media_source": infer_channel(ad_id),
        "ad_id": ad_id,
        "source": "putreport",
        "channel": infer_channel(ad_id),
        "pull_uv": pull_uv,
        "active_uv": active_uv,
        "new_uv": new_uv,
        "att_active_uv": att_active_uv,
        "att_new_uv": att_new_uv,
        "att_success_rate": att_success_rate,
        **income,
        "extra": json.dumps(extra, ensure_ascii=False, sort_keys=True),
    }


def transform_funnel_row(row: dict) -> dict | None:
    ad_id = (row.get("adId") or "").strip()
    dt = (row.get("dt") or "").strip()
    if not ad_id or not dt:
        return None
    income = {}
    for uni_key, src_key in D_INCOME_KEYS_FUNNEL:
        income[uni_key] = _num(row.get(src_key))

    extra = {
        "pullUv_raw": _num(row.get("pullUv")),
        "activeUv_raw": _num(row.get("activeUv")),
        "newUv_raw": _num(row.get("newUv")),
    }
    attribution = (_num(row.get("attActiveUv")), _num(row.get("attNewUv")))
    if not any((*extra.values(), *attribution, *income.values())):
        return None

    media_source = normalize_media_source(row.get("mediaSource"), ad_id)
    return {
        "dt": dt,
        "media_source": media_source,
        "ad_id": ad_id,
        "source": "codefunnel",
        "channel": "invite" if media_source == "invite" else infer_channel(ad_id),
        "pull_uv": _num(row.get("pullUv")),
        "active_uv": _num(row.get("activeUv")),
        "new_uv": _num(row.get("newUv")),
        "att_active_uv": _num(row.get("attActiveUv")),
        "att_new_uv": _num(row.get("attNewUv")),
        "att_success_rate": _num(row.get("attSuccessRate")),
        **income,
        "extra": json.dumps(extra, ensure_ascii=False, sort_keys=True),
    }


# ============ CSV upsert 读写 ============
def load_existing_csv(path: Path) -> dict[tuple[str, str, str], dict]:
    """Read CSV and migrate legacy (dt, ad_id) rows to a source-aware key."""
    existing: dict[tuple[str, str, str], dict] = {}
    if not path.exists():
        return existing
    try:
        with open(path, "r", newline="", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for r in reader:
                media_source = normalize_media_source(r.get("media_source") or r.get("channel"), r.get("ad_id", ""))
                r["media_source"] = media_source
                if not r.get("channel"):
                    r["channel"] = "invite" if media_source == "invite" else infer_channel(r.get("ad_id", ""))
                key = (r.get("dt", ""), media_source, r.get("ad_id", ""))
                if key[0] and key[2]:
                    existing[key] = r
    except Exception as e:
        print(f"[WARN] 读取已有CSV失败，将重建: {e}")
    return existing


def write_dt_adid_csv(path: Path, rows: list[dict]):
    rows_sorted = sorted(rows, key=lambda r: (r["dt"], r.get("media_source", ""), r["ad_id"]))
    # 统一把 None 写为空字符串；数值字段保留数字，extra 保留 JSON 字符串
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=CSV_FIELDS)
        writer.writeheader()
        for r in rows_sorted:
            out = {}
            for k in CSV_FIELDS:
                v = r.get(k)
                if v is None:
                    out[k] = ""
                else:
                    out[k] = v
            writer.writerow(out)


def aggregate_by_adid(rows: list[dict]) -> list[dict]:
    agg: dict[tuple[str, str], dict] = {}
    for r in rows:
        aid = r["ad_id"]
        media_source = normalize_media_source(r.get("media_source"), aid)
        a = agg.setdefault((media_source, aid), {
            "media_source": media_source,
            "ad_id": aid,
            "channel": r["channel"],
            "first_dt": r["dt"],
            "last_dt": r["dt"],
            "days": 0,
            "sources": set(),
            "pull_uv": 0.0,
            "active_uv": 0.0,
            "new_uv": 0.0,
            "att_active_uv": 0.0,
            "att_new_uv": 0.0,
            "d0_income": 0.0,
            "d1_income": 0.0,
            "d3_income": 0.0,
            "d7_income": 0.0,
            "d14_income": 0.0,
            "d30_income": 0.0,
            "d90_income": 0.0,
            "dn_income": 0.0,
        })
        # 日期边界
        if r["dt"] < a["first_dt"]:
            a["first_dt"] = r["dt"]
        if r["dt"] > a["last_dt"]:
            a["last_dt"] = r["dt"]
        a["days"] += 1
        a["sources"].add(r["source"])
        for k in [
            "pull_uv", "active_uv", "new_uv",
            "att_active_uv", "att_new_uv",
            "d0_income", "d1_income", "d3_income", "d7_income",
            "d14_income", "d30_income", "d90_income", "dn_income",
        ]:
            v = _num(r.get(k))
            if v is not None:
                a[k] += v
    out = []
    for _key, a in agg.items():
        a["sources"] = ",".join(sorted(a["sources"]))
        # 四舍五入
        for k in [
            "pull_uv", "active_uv", "new_uv",
            "att_active_uv", "att_new_uv",
            "d0_income", "d1_income", "d3_income", "d7_income",
            "d14_income", "d30_income", "d90_income", "dn_income",
        ]:
            a[k] = round(a[k], 4)
        out.append(a)
    out.sort(key=lambda x: -x["dn_income"])
    return out


def aggregate_by_date(rows: list[dict]) -> list[dict]:
    agg: dict[str, dict] = {}
    for r in rows:
        dt = r["dt"]
        a = agg.setdefault(dt, {
            "dt": dt,
            "rows": 0,
            "ad_ids": set(),
            "pull_uv": 0.0,
            "active_uv": 0.0,
            "new_uv": 0.0,
            "d0_income": 0.0,
            "d1_income": 0.0,
            "d3_income": 0.0,
            "d7_income": 0.0,
            "d14_income": 0.0,
            "d30_income": 0.0,
            "d90_income": 0.0,
            "dn_income": 0.0,
        })
        a["rows"] += 1
        a["ad_ids"].add((normalize_media_source(r.get("media_source"), r["ad_id"]), r["ad_id"]))
        for k in [
            "pull_uv", "active_uv", "new_uv",
            "d0_income", "d1_income", "d3_income", "d7_income",
            "d14_income", "d30_income", "d90_income", "dn_income",
        ]:
            v = _num(r.get(k))
            if v is not None:
                a[k] += v
    out = []
    for dt, a in agg.items():
        a["unique_ad_ids"] = len(a["ad_ids"])
        del a["ad_ids"]
        for k in [
            "pull_uv", "active_uv", "new_uv",
            "d0_income", "d1_income", "d3_income", "d7_income",
            "d14_income", "d30_income", "d90_income", "dn_income",
        ]:
            a[k] = round(a[k], 4)
        out.append(a)
    out.sort(key=lambda x: x["dt"])
    return out


def write_simple_csv(path: Path, rows: list[dict], fieldnames: list[str]):
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for r in rows:
            out = {k: ("" if r.get(k) is None else r.get(k)) for k in fieldnames}
            writer.writerow(out)


# ============ 主流程 ============
async def main():
    parser = argparse.ArgumentParser(description="Unified Funnel Data Bridge")
    parser.add_argument("--from", dest="date_from", default=None, help="起始日期 YYYY-MM-DD")
    parser.add_argument("--to", dest="date_to", default=None, help="结束日期 YYYY-MM-DD")
    parser.add_argument("--mode", choices=["full", "incremental"], default="incremental")
    parser.add_argument("--outdir", default="./NovelFlow_Dashboard")
    parser.add_argument("--result_mode", default="notify",
                        choices=["notify", "display_only", "no_reply", "auto"])
    args = parser.parse_args()

    result_mode = args.result_mode
    if result_mode == "auto":
        result_mode = "notify"

    outdir = Path(args.outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    dt_adid_path = outdir / "unified_funnel_dt_adid.csv"
    by_adid_path = outdir / "unified_funnel_by_adid.csv"
    by_date_path = outdir / "unified_funnel_by_date.csv"
    meta_path = outdir / "unified_funnel_metadata.json"

    # 默认日期（Asia/Shanghai）
    today = datetime.now(SHANGHAI_TZ).date()
    yesterday = today - timedelta(days=1)

    if args.mode == "full":
        date_from = args.date_from or "2026-02-01"
        date_to = args.date_to or yesterday.strftime("%Y-%m-%d")
        # full 模式：忽略现有CSV，直接全量重建
        existing: dict[tuple[str, str, str], dict] = {}
        print(f"[MODE] full 重建: {date_from} ~ {date_to}")
    else:
        # Refresh recent cohorts, or reread an explicitly requested historical window.
        date_to = args.date_to or yesterday.strftime("%Y-%m-%d")
        d_to = datetime.strptime(date_to, "%Y-%m-%d").date()
        default_from = (d_to - timedelta(days=ROLLING_DAYS - 1)).strftime("%Y-%m-%d")
        date_from = args.date_from or default_from
        existing = load_existing_csv(dt_adid_path)
        print(f"[MODE] incremental: 窗口 {date_from} ~ {date_to}, 现有 {len(existing)} 行")

    # 拉取分段
    # 段A (putreport): [date_from, min(date_to, SWITCH_DATE-1)]
    # 段B (code-funnel): [max(date_from, SWITCH_DATE), date_to]
    switch = datetime.strptime(SWITCH_DATE, "%Y-%m-%d").date()
    d_from = datetime.strptime(date_from, "%Y-%m-%d").date()
    d_to = datetime.strptime(date_to, "%Y-%m-%d").date()

    new_rows: list[dict] = []
    segment_info = []

    tm = TokenManager()
    token = tm.get_token()

    # 段A：putreport
    a_from = max(d_from, datetime(2026, 2, 1).date())  # putreport 数据起点
    a_to = min(d_to, switch - timedelta(days=1))
    if a_from <= a_to:
        try:
            raw_a = fetch_putreport(token, a_from.strftime("%Y-%m-%d"), a_to.strftime("%Y-%m-%d"))
            a_rows = []
            for r in raw_a:
                t = transform_putreport_row(r)
                if t:
                    a_rows.append(t)
            print(f"[putreport] 转换有效行: {len(a_rows)}")
            new_rows.extend(a_rows)
            segment_info.append({
                "source": "putreport",
                "from": a_from.strftime("%Y-%m-%d"),
                "to": a_to.strftime("%Y-%m-%d"),
                "raw_rows": len(raw_a),
                "valid_rows": len(a_rows),
            })
        except Exception as e:
            msg = f"putreport 拉取失败: {e}"
            print(f"[ERROR] {msg}")
            raise RuntimeError(msg) from e

    # 段B：code-funnel
    b_from = max(d_from, switch)
    b_to = d_to
    if b_from <= b_to:
        try:
            raw_b = []
            window_start = b_from
            while window_start <= b_to:
                window_end = min(b_to, window_start + timedelta(days=FUNNEL_REQUEST_DAYS - 1))
                raw_b.extend(fetch_code_funnel(token, window_start.isoformat(), window_end.isoformat()))
                window_start = window_end + timedelta(days=1)
            if not raw_b:
                raise RuntimeError("Code funnel returned no rows for the selected reporting window")
            b_rows = []
            for r in raw_b:
                t = transform_funnel_row(r)
                if t:
                    b_rows.append(t)
            print(f"[code-funnel] 死链过滤后有效行: {len(b_rows)}")
            new_rows.extend(b_rows)
            segment_info.append({
                "source": "codefunnel",
                "from": b_from.strftime("%Y-%m-%d"),
                "to": b_to.strftime("%Y-%m-%d"),
                "raw_rows": len(raw_b),
                "valid_rows": len(b_rows),
            })
        except Exception as e:
            msg = f"code-funnel 拉取失败: {e}"
            print(f"[ERROR] {msg}")
            raise RuntimeError(msg) from e

    # 合并：新窗口内数据 upsert 覆盖现有
    upserted = 0
    for r in new_rows:
        key = (r["dt"], normalize_media_source(r.get("media_source"), r["ad_id"]), r["ad_id"])
        if key in existing:
            upserted += 1
        existing[key] = r

    final_rows = list(existing.values())

    # 输出明细 CSV
    write_dt_adid_csv(dt_adid_path, final_rows)

    # 按 ad_id 汇总
    by_adid = aggregate_by_adid(final_rows)
    write_simple_csv(
        by_adid_path,
        by_adid,
        ["media_source", "ad_id", "channel", "first_dt", "last_dt", "days", "sources",
         "pull_uv", "active_uv", "new_uv", "att_active_uv", "att_new_uv",
         "d0_income", "d1_income", "d3_income", "d7_income",
         "d14_income", "d30_income", "d90_income", "dn_income"],
    )

    # 按日期汇总
    by_date = aggregate_by_date(final_rows)
    write_simple_csv(
        by_date_path,
        by_date,
        ["dt", "rows", "unique_ad_ids",
         "pull_uv", "active_uv", "new_uv",
         "d0_income", "d1_income", "d3_income", "d7_income",
         "d14_income", "d30_income", "d90_income", "dn_income"],
    )

    # 统计
    total_rows = len(final_rows)
    dts = sorted({r["dt"] for r in final_rows})
    date_min = dts[0] if dts else ""
    date_max = dts[-1] if dts else ""
    n_putreport = sum(1 for r in final_rows if r["source"] == "putreport")
    n_codefunnel = sum(1 for r in final_rows if r["source"] == "codefunnel")
    n_channel_link = sum(1 for r in final_rows if r["channel"] == "link")
    n_channel_code = sum(1 for r in final_rows if r["channel"] == "code")
    n_channel_invite = sum(1 for r in final_rows if r["channel"] == "invite")
    n_channel_unknown = sum(1 for r in final_rows if r["channel"] == "unknown")

    def s(k):
        return round(sum((_num(r.get(k)) or 0) for r in final_rows), 2)

    stat = {
        "total_rows": total_rows,
        "date_range": [date_min, date_max],
        "unique_dates": len(dts),
        "unique_ad_ids": len({(normalize_media_source(r.get("media_source"), r["ad_id"]), r["ad_id"]) for r in final_rows}),
        "source_breakdown": {"putreport": n_putreport, "codefunnel": n_codefunnel},
        "channel_breakdown": {"link": n_channel_link, "code": n_channel_code, "invite": n_channel_invite, "unknown": n_channel_unknown},
        "pull_uv": s("pull_uv"),
        "active_uv": s("active_uv"),
        "new_uv": s("new_uv"),
        "d0_income": s("d0_income"),
        "d14_income": s("d14_income"),
        "d30_income": s("d30_income"),
        "d90_income": s("d90_income"),
        "dn_income": s("dn_income"),
    }

    # 分段收入（本次拉取窗口内）
    win_stat = {}
    for seg in segment_info:
        src = seg["source"]
        src_rows = [r for r in new_rows if r["source"] == src]
        win_stat[src] = {
            "rows": len(src_rows),
            "dn_income": round(sum((_num(r.get("dn_income")) or 0) for r in src_rows), 2),
            "d14_income": round(sum((_num(r.get("d14_income")) or 0) for r in src_rows), 2),
            "d90_income": round(sum((_num(r.get("d90_income")) or 0) for r in src_rows), 2),
            "pull_uv": round(sum((_num(r.get("pull_uv")) or 0) for r in src_rows), 2),
            "active_uv": round(sum((_num(r.get("active_uv")) or 0) for r in src_rows), 2),
        }

    metadata = {
        "generated_at": datetime.now(SHANGHAI_TZ).strftime("%Y-%m-%d %H:%M:%S %z"),
        "mode": args.mode,
        "window": {"from": date_from, "to": date_to},
        "switch_date": SWITCH_DATE,
        "segments": segment_info,
        "window_stats": win_stat,
        "global_stats": stat,
        "schema": {
            "primary_key": ["dt", "media_source", "ad_id"],
            "fields": {
                "dt": "日期 YYYY-MM-DD",
                "media_source": "标准化报表维度: link | code | invite | unknown",
                "ad_id": "广告/链接/邀请码标识",
                "source": "数据来源: putreport | codefunnel",
                "channel": "link(24位hex短链) | code(≥3位纯数字搜索码) | unknown",
                "pull_uv": "点击UV: code-funnel=pullUv; putreport=h5landingpageclickusernum(落页点击UV),空时回退linkclicks",
                "active_uv": "激活UV/新用户: code-funnel=activeUv; putreport=newusernum",
                "new_uv": "新注册UV: code-funnel=newUv; putreport=newusernum(无独立字段,与active_uv相同)",
                "att_active_uv": "归因激活UV: code-funnel=attActiveUv; putreport=null(无此字段)",
                "att_new_uv": "归因新用户UV: code-funnel=attNewUv; putreport=null(无此字段)",
                "att_success_rate": "归因成功率%: code-funnel=attSuccessRate; putreport=attributionsuccessrate",
                "d0_income": "当日收入($)",
                "d1/d3/d7/d14/d30/d90_income": "对应cohort窗口累计收入($)",
                "dn_income": "最终总收入($): code-funnel=dnIncome; putreport=d240income(经验证d180≈d240已收敛)",
                "extra": "来源特有字段 JSON (putreport保留impressions/clicks/spend/subscriptions等; code-funnel保留原始UV字段)",
            },
            "field_mapping_notes": [
                "putreport 没有独立的 pullUv/激活/新注册 细分，pull_uv 取 h5landingpageclickusernum 近似；active_uv/new_uv 都取 newusernum。",
                "putreport 没有 attActiveUv/attNewUv，统一置 null。",
                "putreport dn_income 使用 d240income 作为最终值（2-4月数据 d180==d240，已收敛）。",
                "code-funnel 数据从 2026-05-01 起；已过滤 pullUv=0 且 dnIncome=0 的死链占位行。",
                "code-funnel groupings 使用 snake_case('dt','media_source','ad_id')，返回字段是 camelCase(dt,mediaSource,adId)。",
            ],
        },
        "outputs": {
            "dt_adid_csv": str(dt_adid_path),
            "by_adid_csv": str(by_adid_path),
            "by_date_csv": str(by_date_path),
        },
    }
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(metadata, f, ensure_ascii=False, indent=2)

    # 控制台统计
    print("\n========== 统计 ==========")
    print(json.dumps(stat, ensure_ascii=False, indent=2))
    print(f"\n[OUT] {dt_adid_path}")
    print(f"[OUT] {by_adid_path}")
    print(f"[OUT] {by_date_path}")
    print(f"[OUT] {meta_path}")

    msg = (
        f"✅ 统一漏斗数据已更新（{args.mode}），窗口 {date_from}~{date_to}\n"
        f"- 总 {stat['total_rows']} 行，日期 {stat['date_range'][0]}~{stat['date_range'][1]}，{stat['unique_ad_ids']} 个ad_id\n"
        f"- 来源占比 putreport {n_putreport} / codefunnel {n_codefunnel}\n"
        f"- 总收入 dn=${stat['dn_income']}（d14=${stat['d14_income']}, d30=${stat['d30_income']}, d90=${stat['d90_income']}）\n"
        f"- 总UV pull={stat['pull_uv']} active={stat['active_uv']} new={stat['new_uv']}\n"
        f"- 本次窗口分段: " +
        "; ".join(f"{k} rows={v['rows']} dn=${v['dn_income']}" for k, v in win_stat.items())
    )

    print(msg)


if __name__ == "__main__":
    asyncio.run(main())
