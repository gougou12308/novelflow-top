#!/usr/bin/env python3
"""
NovelFlow Dashboard 统一数据管道 (pipeline_unified_push.py)
============================================================

流程：
1. 调用 unified_funnel_data.py --mode incremental 刷新 dt×ad_id 明细 CSV（幂等）
2. 读取 unified_funnel_dt_adid.csv
3. 从 Upstash Redis 拉 nf_subs 全量提交，建立 ad_id(linkId/code) → 推广者映射
4. 同时合并本地 submissions.json 作为补充
5. 聚合产出三个 JSON 文件：
   - data.json            （按推广者聚合，兼容旧字段，新增 subscription_revenue_dn 等）
   - link-stats.json      （按 ad_id 明细，所有 1000+ ad_id）
   - ad_id_details.json   （前端 per-ad_id 详情页使用）
6. 备份旧 data.json / link-stats.json（带日期后缀）
7. git add + commit + push 到 main 分支

用法：
    python3 pipeline_unified_push.py [result_mode] [--no-push]
        result_mode: display_only | notify | no_reply | auto (默认 notify)
        --no-push : 仅生成本地文件，不执行 git push（供调试）
"""
import base64
import csv
import json
import os
import re
import subprocess
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import requests

# ============ 常量 ============
SCRIPT_DIR = Path(__file__).resolve().parent
REPO_DIR = Path(
    os.environ.get("NOVELFLOW_REPO_DIR", SCRIPT_DIR.parent / "dashboard")
).expanduser().resolve()
UNIFIED_SCRIPT = SCRIPT_DIR / "unified_funnel_data.py"
UNIFIED_CSV = REPO_DIR / "unified_funnel_dt_adid.csv"
SUBMISSIONS_JSON = REPO_DIR / "submissions.json"

ATTRIBUTION_FILE = os.environ.get("NOVELFLOW_ATTRIBUTION_FILE", "")

# 本地 campaign_config.json（含 2-4 月 putreport 时代老 campaign → koc_username 映射）
CAMPAIGN_CONFIG_JSON = REPO_DIR / "campaign_config.json"
# 推广者收入快照（可选，用于补充一些映射校验）
PROMOTER_DETAIL_JSON = REPO_DIR / "promoter_income_detail_20260201_20260705.json"

GIT_COMMIT_MSG = "data: switch to unified_funnel pipeline (putreport 2-4月 + code-funnel 5月+)"

# GitHub API 配置（git CLI TLS 超时时 fallback 使用）
GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN", "")
GITHUB_REPO = os.environ.get("GITHUB_REPO", "loboscantante849-coder/novelflow-dashboard")
GITHUB_BRANCH = os.environ.get("GITHUB_BRANCH", "main")
GITHUB_API_BASE = f"https://api.github.com/repos/{GITHUB_REPO}"
GITHUB_API_HEADERS = {
    "Authorization": f"Bearer {GITHUB_TOKEN}",
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
}

# -------- 推广者别名表：同一人多账号拼写合并 --------
# key = 归一化后的 canonical username (小写、空格/下划线/连字符都保留下划线)
# value = {aliases:[原始discordUsername变体], display_name: 展示名}
USER_ALIAS_MAP = {
    "eliza_stellar": {
        "aliases": ["Eliza Stellar", "Eliza_Star", "Eliza Star", "Eliza_Stellar", "elizastellar"],
        "display_name": "Eliza Stellar",
    },
    "cons_espher": {
        "aliases": ["Cons Espher", "@Cons Espher"],
        "display_name": "Cons Espher",
    },
    "ndidi2000": {
        "aliases": ["Ndidi2000", "ndidi2000"],
        "display_name": "Ndidi2000",
    },
}
UNMAPPED_KEY = "_unmapped"

# 数据字段
NUMERIC_FIELDS = [
    "pull_uv", "active_uv", "new_uv",
    "d0_income", "d1_income", "d3_income", "d7_income",
    "d14_income", "d30_income", "d90_income", "dn_income",
]


# ============ 工具函数 ============
def canonize_username(raw: str) -> str:
    """把 discordUsername 归一化到 canonical key。

    规则：trim -> 去掉前导 @ -> 先查 USER_ALIAS_MAP；否则 lowercase + 把空白/下划线/连字符统一成 _
    """
    if not raw:
        return ""
    s = raw.strip().lstrip("@")
    # 别名表：精确匹配原始字符串（大小写不敏感）
    s_lower_original = s.lower()
    for canon, info in USER_ALIAS_MAP.items():
        for alias in info["aliases"]:
            if alias.lower() == s_lower_original:
                return canon
    # 通用归一化：所有空白类字符 + 下划线 + 连字符 都归为单个下划线
    norm = re.sub(r"[\s_\-]+", "_", s).strip("_").lower()
    return norm


def display_name_from_canon(canon: str, raw_observed: str = "") -> str:
    """canonical key 对应的展示名。"""
    if canon in USER_ALIAS_MAP:
        return USER_ALIAS_MAP[canon]["display_name"]
    if canon == UNMAPPED_KEY:
        return "(未映射推广者)"
    # 若有别名表未覆盖、其他账号，用第一次见到的原字符串
    return raw_observed or canon


def infer_channel(ad_id: str) -> str:
    s = str(ad_id or "").strip()
    if re.fullmatch(r"[0-9a-fA-F]{24}", s):
        return "link"
    if re.fullmatch(r"\d{3,}", s):
        return "code"
    return "unknown"


def normalize_media_source(value: str, ad_id: str = "") -> str:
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


def mapping_key(channel: str, ad_id: str) -> tuple[str, str]:
    return normalize_media_source(channel, ad_id), str(ad_id or "").strip()


def output_ad_id(channel: str, ad_id: str) -> str:
    return f"invite:{ad_id}" if channel == "invite" else ad_id


def parse_float(v):
    if v is None or v == "" or (isinstance(v, str) and v.strip() == ""):
        return 0.0
    try:
        return float(v)
    except Exception:
        return 0.0


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def validate_runtime_config() -> None:
    missing = [
        name for name, value in (
            ("NOVELFLOW_ATTRIBUTION_FILE", ATTRIBUTION_FILE),
            ("OIDC_USERNAME", os.environ.get("OIDC_USERNAME", "")),
            ("OIDC_PASSWORD", os.environ.get("OIDC_PASSWORD", "")),
        ) if not value
    ]
    if missing:
        raise RuntimeError("Missing required environment variables: " + ", ".join(missing))
    if not REPO_DIR.is_dir():
        raise RuntimeError(f"NOVELFLOW_REPO_DIR is not a directory: {REPO_DIR}")


# ============ 步骤：刷新 unified CSV ============
def refresh_unified_csv(mode: str = "incremental", backfill: bool = False):
    print(f"[1/6] 刷新 unified CSV (mode={mode}) ...")
    if not UNIFIED_SCRIPT.exists():
        raise FileNotFoundError(f"unified_funnel_data.py 不存在: {UNIFIED_SCRIPT}")
    outdir = str(REPO_DIR)
    cmd = [sys.executable, str(UNIFIED_SCRIPT), "--mode", mode, "--outdir", outdir]
    if backfill:
        cmd.extend(["--from", "2026-02-01"])
    result = subprocess.run(
        cmd, cwd=str(SCRIPT_DIR), capture_output=True, text=True, timeout=1800,
        env=os.environ.copy(),
    )
    print(result.stdout[-1200:])
    if result.returncode != 0:
        print("STDERR:", result.stderr[-2000:])
        raise RuntimeError(f"unified_funnel_data.py 执行失败 rc={result.returncode}")
    print("    unified CSV 刷新完成")


# ============ 步骤：加载推广者映射 ============
def load_production_mapping() -> dict:
    snapshot = json.loads(Path(ATTRIBUTION_FILE).read_text(encoding="utf-8"))
    if snapshot.get("source") != "novelflow-production":
        raise RuntimeError("Unexpected attribution snapshot source")
    submissions, equity, channels = (
        snapshot.get(name) for name in ("submissions", "equity", "channels")
    )
    if not all(isinstance(records, list) for records in (submissions, equity, channels)) or not submissions:
        raise RuntimeError("Production attribution export is missing required records")
    mapping = {}
    conflicts = set()

    def claim(channel, asset_id, username, book_name="", book_id=""):
        key = mapping_key(channel, asset_id)
        owner = canonize_username(str(username or ""))
        if not owner or owner == "anonymous" or key[1] in {"", "null", "undefined"} or key in conflicts:
            return
        existing = mapping.get(key)
        if existing and existing["username_canon"] != owner:
            conflicts.add(key)
            del mapping[key]
        elif not existing:
            mapping[key] = {
                "username_raw": username,
                "username_canon": owner,
                "book_name": book_name,
                "book_id": book_id,
                "channel": channel,
            }

    for row in submissions:
        if str(row.get("status", "")).lower() in {"pending", "awaiting_confirmation", "failed", "rejected", "error"}:
            continue
        owner = row.get("discordUsername") or row.get("username")
        metadata = (owner, row.get("matchedBookName") or row.get("bookName"), row.get("bookId"))
        claim("link", row.get("linkId"), *metadata)
        if row.get("inviteCode"):
            claim("invite", row["inviteCode"], *metadata)
        else:
            claim("code", row.get("code"), *metadata)

    for row in equity:
        if row.get("bookId") and row.get("status") != "unbound":
            claim("invite", row.get("code"), row.get("owner"), row.get("bookTitle"), row.get("bookId"))

    submitted_keys = set(mapping)
    for row in channels:
        key = mapping_key("link", row.get("channelNameId"))
        if key not in submitted_keys:
            claim("link", row.get("channelNameId"), row.get("owner"))

    mapping = load_mapping_from_local(mapping)
    mapping = load_mapping_from_campaign_config(mapping)
    for key in conflicts:
        mapping.pop(key, None)
    print(f"[2/6] Production attribution: {len(submissions)} submissions, "
          f"{len(mapping)} mapped assets, {len(conflicts)} unresolved conflicts")
    return mapping


def load_mapping_from_local(redis_map: dict) -> dict:
    """读 submissions.json，把 Redis 中缺失/匿名的补全。"""
    print("    补充本地 submissions.json ...")
    if not SUBMISSIONS_JSON.exists():
        print("    submissions.json 不存在，跳过")
        return redis_map
    with open(SUBMISSIONS_JSON, "r", encoding="utf-8") as f:
        subs = json.load(f)
    added = 0
    for obj in subs or []:
        if not isinstance(obj, dict):
            continue
        user_raw = (obj.get("discordUsername") or "").strip()
        username_canon = canonize_username(user_raw) if user_raw and user_raw.lower() != "anonymous" else ""
        book_name = obj.get("matchedBookName") or obj.get("bookName") or ""
        book_id = obj.get("bookId") or ""
        submitted_at = obj.get("submittedAt") or ""
        link_id = (obj.get("linkId") or "").strip()
        code = str(obj.get("code") or "").strip()

        def _merge(ad_id, ch):
            nonlocal added
            if not ad_id:
                return
            entry = {
                "username_raw": user_raw if username_canon else "",
                "username_canon": username_canon,
                "book_name": book_name,
                "book_id": book_id,
                "submitted_at": submitted_at,
                "channel": ch,
            }
            key = mapping_key(ch, ad_id)
            existing = redis_map.get(key)
            if not existing:
                redis_map[key] = entry
                added += 1
            elif not existing["username_canon"] and entry["username_canon"]:
                redis_map[key] = entry
                added += 1

        if link_id:
            _merge(link_id, "link")
        if code:
            _merge(code, "code")
    print(f"    本地补充后，映射总数 {len(redis_map)}（新增/补全 {added} 条）")
    return redis_map


# ============ 步骤：读 CSV 聚合 ============
def load_mapping_from_campaign_config(redis_map: dict) -> dict:
    """读本地 campaign_config.json，把 2-4 月 putreport 老 campaign_id → 推广者也加进映射。"""
    added = 0
    if not CAMPAIGN_CONFIG_JSON.exists():
        return redis_map
    try:
        cc = json.loads(CAMPAIGN_CONFIG_JSON.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"    campaign_config.json 解析失败: {e}")
        return redis_map
    for c in (cc.get("campaign_ids", []) + cc.get("historical_campaign_ids", [])):
        cid = (c.get("id") or "").strip()
        u = (c.get("koc_username") or "").strip()
        if not cid or not u or u.lower() == "unknown":
            continue
        canon = canonize_username(u)
        # 若已在映射里且有用户名，保留；否则补进去
        key = mapping_key("link", cid)
        existing = redis_map.get(key)
        entry = {
            "username_raw": u,
            "username_canon": canon,
            "book_name": "",
            "book_id": "",
            "submitted_at": "",
            "channel": "link",
        }
        if not existing or not existing.get("username_canon"):
            redis_map[key] = entry
            added += 1
    print(f"    campaign_config.json 补全 {added} 条老 campaign 映射")
    return redis_map


# ============ 步骤：读 CSV ============
def load_csv_rows() -> tuple:
    print("[3/6] 读取 unified_funnel_dt_adid.csv ...")
    rows = []
    date_min, date_max = None, None
    with open(UNIFIED_CSV, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        for r in reader:
            dt = (r.get("dt") or "").strip()
            ad_id = (r.get("ad_id") or "").strip()
            if not dt or not ad_id:
                continue
            source = (r.get("source") or "").strip()
            media_source = normalize_media_source(r.get("media_source") or r.get("channel"), ad_id)
            channel_csv = "invite" if media_source == "invite" else ((r.get("channel") or "").strip() or infer_channel(ad_id))
            row = {
                "dt": dt,
                "media_source": media_source,
                "ad_id": ad_id,
                "source": source,
                "channel": channel_csv,
            }
            for k in NUMERIC_FIELDS:
                row[k] = parse_float(r.get(k))
            rows.append(row)
            if date_min is None or dt < date_min:
                date_min = dt
            if date_max is None or dt > date_max:
                date_max = dt
    print(f"    读入 {len(rows)} 行，日期范围 {date_min} ~ {date_max}")
    return rows, date_min, date_max


# ============ 步骤：聚合 ============
def aggregate(rows: list, mapping: dict, date_min: str, date_max: str):
    print("[4/6] 聚合数据 ...")

    # 初始化数据结构
    # per user（canon key）聚合
    users = defaultdict(lambda: {
        "name": "",
        "link_visits": 0.0,
        "link_unique": 0.0,
        "unique_visitors": 0.0,
        "new_users": 0.0,
        "subscription_revenue": 0.0,   # d14
        "subscription_revenue_dn": 0.0,
        "ad_revenue": 0.0,
        "link_visits_daily": defaultdict(float),
        "link_unique_daily": defaultdict(float),
        "new_users_daily": defaultdict(float),
        "subscription_revenue_daily": defaultdict(float),
        "subscription_revenue_dn_daily": defaultdict(float),
        "books": set(),
        "first_active": None,
        "last_active": None,
    })

    # per link_id (linkId keyed) - 同 users 结构，兼容旧 by-link 查询
    by_link_id = defaultdict(lambda: {
        "name": "",
        "link_visits": 0.0,
        "link_unique": 0.0,
        "unique_visitors": 0.0,
        "new_users": 0.0,
        "subscription_revenue": 0.0,
        "subscription_revenue_dn": 0.0,
        "ad_revenue": 0.0,
        "link_visits_daily": defaultdict(float),
        "link_unique_daily": defaultdict(float),
        "new_users_daily": defaultdict(float),
        "subscription_revenue_daily": defaultdict(float),
        "subscription_revenue_dn_daily": defaultdict(float),
        "books": set(),
        "first_active": None,
        "last_active": None,
        "koc_username": None,
        "book_name": "",
        "channel": "",
    })

    # per ad_id 明细
    ad_stats = defaultdict(lambda: {
        "koc_username": None,
        "koc_username_canon": None,
        "book_name": None,
        "book_id": None,
        "channel": None,
        "sources": defaultdict(int),  # source -> row count
        "pull_uv": 0.0,
        "active_uv": 0.0,
        "unique_users": 0.0,
        "new_users": 0.0,
        "d0_income": 0.0,
        "d14_income": 0.0,
        "d30_income": 0.0,
        "dn_income": 0.0,
        "daily": {},   # dt -> {uv, new, d14, dn}
        "first_seen": None,
        "last_seen": None,
    })

    for row in rows:
        dt = row["dt"]
        ad_id = row["ad_id"]
        channel = row["channel"] or infer_channel(ad_id)
        source = row["source"]
        uv = row["pull_uv"]
        active = row["active_uv"]
        new = row["new_uv"]
        d14 = row["d14_income"]
        dn = row["dn_income"]

        media_source = normalize_media_source(row.get("media_source") or channel, ad_id)
        # Map by source and id so a numeric code and invite code never collide.
        info = mapping.get(mapping_key(media_source, ad_id), {})
        canon = info.get("username_canon") or UNMAPPED_KEY
        user_raw = info.get("username_raw") or ("(未映射)" if canon == UNMAPPED_KEY else canon)
        book_name = info.get("book_name") or ""
        book_id = info.get("book_id") or ""

        # --- 累计 ad_stats ---
        ast = ad_stats[(media_source, ad_id)]
        ast["ad_id"] = ad_id
        ast["media_source"] = media_source
        ast["channel"] = channel
        if canon != UNMAPPED_KEY:
            ast["koc_username"] = user_raw
            ast["koc_username_canon"] = canon
        if book_name and not ast["book_name"]:
            ast["book_name"] = book_name
        if book_id and not ast["book_id"]:
            ast["book_id"] = book_id
        ast["sources"][source] = ast["sources"].get(source, 0) + 1
        ast["pull_uv"] += uv
        ast["active_uv"] += active
        ast["unique_users"] += uv
        ast["new_users"] += new
        ast["d0_income"] += row["d0_income"]
        ast["d14_income"] += d14
        ast["d30_income"] += row["d30_income"]
        ast["dn_income"] += dn
        if dt not in ast["daily"]:
            ast["daily"][dt] = {"uv": 0.0, "active": 0.0, "new": 0.0, "d14": 0.0, "dn": 0.0}
        d = ast["daily"][dt]
        d["uv"] += uv
        d["active"] += active
        d["new"] += new
        d["d14"] += d14
        d["dn"] += dn
        if ast["first_seen"] is None or dt < ast["first_seen"]:
            ast["first_seen"] = dt
        if ast["last_seen"] is None or dt > ast["last_seen"]:
            ast["last_seen"] = dt

        # --- 累计 user 聚合 ---
        u = users[canon]
        if not u["name"]:
            u["name"] = display_name_from_canon(canon, user_raw)
        u["link_visits"] += uv
        u["link_unique"] += uv
        u["unique_visitors"] += uv
        u["new_users"] += new
        u["subscription_revenue"] += d14
        u["subscription_revenue_dn"] += dn
        u["link_visits_daily"][dt] += uv
        u["link_unique_daily"][dt] += uv
        u["new_users_daily"][dt] += new
        u["subscription_revenue_daily"][dt] += d14
        u["subscription_revenue_dn_daily"][dt] += dn
        if book_name:
            u["books"].add(book_name)
        if u["first_active"] is None or dt < u["first_active"]:
            u["first_active"] = dt
        if u["last_active"] is None or dt > u["last_active"]:
            u["last_active"] = dt

        # --- 累计 by_link_id 索引（只对 link 类型）---
        if channel == "link":
            bl = by_link_id[ad_id]
            bl["name"] = book_name or ad_id
            bl["koc_username"] = user_raw if canon != UNMAPPED_KEY else None
            bl["book_name"] = book_name
            bl["channel"] = channel
            bl["link_visits"] += uv
            bl["link_unique"] += uv
            bl["unique_visitors"] += uv
            bl["new_users"] += new
            bl["subscription_revenue"] += d14
            bl["subscription_revenue_dn"] += dn
            bl["link_visits_daily"][dt] += uv
            bl["link_unique_daily"][dt] += uv
            bl["new_users_daily"][dt] += new
            bl["subscription_revenue_daily"][dt] += d14
            bl["subscription_revenue_dn_daily"][dt] += dn
            if book_name:
                bl["books"].add(book_name)
            if bl["first_active"] is None or dt < bl["first_active"]:
                bl["first_active"] = dt
            if bl["last_active"] is None or dt > bl["last_active"]:
                bl["last_active"] = dt

    # 转普通 dict，set 转 count
    def _finalize_user(u):
        return {
            "name": u["name"],
            "link_visits": round(u["link_visits"], 2),
            "link_unique": round(u["link_unique"], 2),
            "unique_visitors": round(u["unique_visitors"], 2),
            "new_users": round(u["new_users"], 2),
            "subscription_revenue": round(u["subscription_revenue"], 2),
            "subscription_revenue_dn": round(u["subscription_revenue_dn"], 2),
            "ad_revenue": 0.0,
            "link_visits_daily": {k: round(v, 2) for k, v in sorted(u["link_visits_daily"].items())},
            "link_unique_daily": {k: round(v, 2) for k, v in sorted(u["link_unique_daily"].items())},
            "new_users_daily": {k: round(v, 2) for k, v in sorted(u["new_users_daily"].items())},
            "subscription_revenue_daily": {k: round(v, 2) for k, v in sorted(u["subscription_revenue_daily"].items())},
            "subscription_revenue_dn_daily": {k: round(v, 2) for k, v in sorted(u["subscription_revenue_dn_daily"].items())},
            "books_count": len(u["books"]),
            "first_active": u["first_active"],
            "last_active": u["last_active"],
            "last_updated": now_iso(),
        }

    users_out = {k: _finalize_user(v) for k, v in users.items()}
    by_link_out = {}
    for lid, v in by_link_id.items():
        entry = _finalize_user(v)
        entry["koc_username"] = v["koc_username"]
        entry["book_name"] = v["book_name"]
        entry["channel"] = v["channel"]
        by_link_out[lid] = entry

    # ad_stats 转为 links dict (link-stats.json) & ad_id_details.ad_ids
    links_out = {}
    ad_ids_detail = {}
    total_rows = len(rows)
    for (_media_source, _ad_id), ast in ad_stats.items():
        ad_id = ast["ad_id"]
        media_source = ast["media_source"]
        result_key = output_ad_id(media_source, ad_id)
        # source mix
        src_total = sum(ast["sources"].values()) or 1
        source_mix = {}
        sources_present = set()
        for s, c in ast["sources"].items():
            source_mix[s] = round(c * 100.0 / src_total, 1)
            sources_present.add(s)
        if len(sources_present) == 1:
            src_label = next(iter(sources_present))
        else:
            src_label = "mixed"

        daily_list = []
        for dt in sorted(ast["daily"].keys()):
            d = ast["daily"][dt]
            daily_list.append({
                "dt": dt,
                "pull_uv": round(d["uv"], 2),
                "active_uv": round(d["active"], 2),
                "new_uv": round(d["new"], 2),
                "d14_income": round(d["d14"], 2),
                "dn_income": round(d["dn"], 2),
            })

        channel_final = ast["channel"] or infer_channel(ad_id)

        links_out[result_key] = {
            "ad_id": ad_id,
            "media_source": media_source,
            "koc_username": ast["koc_username"],
            "book_name": ast["book_name"],
            "book_id": ast["book_id"],
            "channel": channel_final,
            "source": src_label,
            "visits": round(ast["pull_uv"], 2),
            "unique_users": round(ast["unique_users"], 2),
            "new_users": round(ast["new_users"], 2),
            "d0_income": round(ast["d0_income"], 2),
            "d14_income": round(ast["d14_income"], 2),
            "d30_income": round(ast["d30_income"], 2),
            "dn_income": round(ast["dn_income"], 2),
            "first_seen": ast["first_seen"],
            "last_seen": ast["last_seen"],
            "daily": {
                d["dt"]: {
                    "uv": d["pull_uv"],
                    "new": d["new_uv"],
                    "d14": d["d14_income"],
                    "dn": d["dn_income"],
                } for d in daily_list
            },
        }

        ad_ids_detail[result_key] = {
            "ad_id": ad_id,
            "media_source": media_source,
            "channel": channel_final,
            "username": ast["koc_username"],
            "username_canon": ast["koc_username_canon"],
            "book_name": ast["book_name"],
            "book_id": ast["book_id"],
            "stats": {
                "pull_uv": round(ast["pull_uv"], 2),
                "active_uv": round(ast["active_uv"], 2),
                "new_uv": round(ast["new_users"], 2),
                "d0_income": round(ast["d0_income"], 2),
                "d7_income": 0.0,
                "d14_income": round(ast["d14_income"], 2),
                "d30_income": round(ast["d30_income"], 2),
                "d90_income": 0.0,
                "dn_income": round(ast["dn_income"], 2),
            },
            "daily": daily_list,
            "first_seen": ast["first_seen"],
            "last_seen": ast["last_seen"],
            "source_mix": source_mix,
        }

    # by_promoter 聚合
    by_promoter = {}
    for canon, u in users.items():
        if canon == UNMAPPED_KEY:
            continue
        promoter_links = []
        promoter_codes = []
        promoter_invites = []
        promoter_books = defaultdict(lambda: {"name": "", "ad_ids": [], "uv": 0.0, "new": 0.0, "dn": 0.0})
        total_uv = 0.0
        total_new = 0.0
        total_dn = 0.0
        for (_media_source, _ad_id), ast in ad_stats.items():
            ad_id = ast["ad_id"]
            media_source = ast["media_source"]
            result_key = output_ad_id(media_source, ad_id)
            if ast.get("koc_username_canon") != canon:
                continue
            ch = ast["channel"] or infer_channel(ad_id)
            bk = ast["book_name"] or "(unknown)"
            promoter_books[bk]["name"] = bk
            promoter_books[bk]["ad_ids"].append(result_key)
            promoter_books[bk]["uv"] += ast["pull_uv"]
            promoter_books[bk]["new"] += ast["new_users"]
            promoter_books[bk]["dn"] += ast["dn_income"]
            total_uv += ast["pull_uv"]
            total_new += ast["new_users"]
            total_dn += ast["dn_income"]
            if ch == "link":
                promoter_links.append(ad_id)
            elif ch == "code":
                promoter_codes.append(ad_id)
            elif ch == "invite":
                promoter_invites.append(ad_id)
        books_list = sorted(promoter_books.values(), key=lambda x: -x["dn"])
        for b in books_list:
            b["uv"] = round(b["uv"], 2)
            b["new"] = round(b["new"], 2)
            b["dn"] = round(b["dn"], 2)
        by_promoter[canon] = {
            "display_name": u["name"],
            "total_uv": round(total_uv, 2),
            "total_new": round(total_new, 2),
            "total_dn": round(total_dn, 2),
            "link_count": len(promoter_links),
            "code_count": len(promoter_codes),
            "invite_count": len(promoter_invites),
            "books": books_list,
            "links": sorted(promoter_links),
            "codes": sorted(promoter_codes),
            "invites": sorted(promoter_invites),
        }

    # 统计
    mapped_ad_ids = sum(1 for a in ad_stats.values() if a["koc_username_canon"])
    unmapped_ad_ids = len(ad_stats) - mapped_ad_ids
    total_dn = round(sum(a["dn_income"] for a in ad_stats.values()), 2)
    total_uv = round(sum(a["pull_uv"] for a in ad_stats.values()), 2)
    total_new = round(sum(a["new_users"] for a in ad_stats.values()), 2)
    ad_stats_out = {
        output_ad_id(ast.get("media_source") or ast.get("channel"), ast.get("ad_id")): ast
        for ast in ad_stats.values()
    }

    return {
        "users": users_out,
        "by_link_id": by_link_out,
        "links": links_out,
        "ad_ids": ad_ids_detail,
        "by_promoter": by_promoter,
        "stats": {
            "total_ad_ids": len(ad_stats),
            "mapped_ad_ids": mapped_ad_ids,
            "unmapped_ad_ids": unmapped_ad_ids,
            "total_promoters": len(users_out) - 1,  # 去掉_unmapped
            "total_dn": total_dn,
            "total_uv": total_uv,
            "total_new": total_new,
        },
        "date_min": date_min,
        "date_max": date_max,
        "ad_stats": ad_stats_out,
    }


# ============ 步骤：写 JSON + 备份 ============
def write_outputs(agg: dict):
    print("[5/6] 备份旧文件并写入新 JSON ...")
    today = datetime.now().strftime("%Y%m%d")

    def _backup(p: Path):
        if p.exists():
            bak = p.with_name(f"{p.name}.bak.{today}")
            if not bak.exists():
                bak.write_bytes(p.read_bytes())
                print(f"    备份: {p.name} -> {bak.name}")

    _backup(REPO_DIR / "data.json")
    _backup(REPO_DIR / "link-stats.json")

    lu = now_iso()
    dr = {"from": agg["date_min"], "to": agg["date_max"]}

    # data.json
    data_json = {
        "last_updated": lu,
        "data_source": "unified_funnel_v1",
        "date_range": dr,
        "users": agg["users"],
        "by_link_id": agg["by_link_id"],
    }
    (REPO_DIR / "data.json").write_text(
        json.dumps(data_json, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # link-stats.json
    link_stats = {
        "last_updated": lu,
        "date_range": dr,
        "links": agg["links"],
    }
    (REPO_DIR / "link-stats.json").write_text(
        json.dumps(link_stats, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # ad_id_details.json
    ad_id_details = {
        "last_updated": lu,
        "date_range": dr,
        "total_ad_ids": agg["stats"]["total_ad_ids"],
        "mapped_ad_ids": agg["stats"]["mapped_ad_ids"],
        "unmapped_ad_ids": agg["stats"]["unmapped_ad_ids"],
        "ad_ids": agg["ad_ids"],
        "by_promoter": agg["by_promoter"],
    }
    (REPO_DIR / "ad_id_details.json").write_text(
        json.dumps(ad_id_details, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    print(f"    写入 data.json / link-stats.json / ad_id_details.json 完成")


# ============ 步骤：git commit + push ============
def _git_run(args, check=True, timeout=120):
    """在 REPO_DIR 中执行一条 git 命令，失败时打印 stdout/stderr 并抛错。"""
    cmd = ["git"] + args
    r = subprocess.run(cmd, cwd=str(REPO_DIR), capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0 and check:
        print("git stdout:", r.stdout[-500:])
        print("git stderr:", r.stderr[-500:])
        raise RuntimeError(f"git {' '.join(args)} failed rc={r.returncode}: {r.stderr.strip()[-300:]}")
    return r


def _git_retry_net(args, tries=4, delay=5):
    """fetch/push 等网络操作重试；失败时抛 RuntimeError。缩短单命令超时以适配 fallback。"""
    last_err = None
    action = args[1] if len(args) > 1 else args[0]
    # 单次命令超时更短（60s），累计 4 次约 4*60+3*5 ≈ 255s，留出 fallback 和上游超时空间
    per_timeout = 60
    for i in range(1, tries + 1):
        try:
            r = _git_run(args, check=True, timeout=per_timeout)
            return r
        except Exception as e:
            last_err = e
            print(f"    [net] {action} attempt {i}/{tries} failed: {e}")
            if i < tries:
                time.sleep(delay)
    raise last_err


def _collect_files_to_push() -> list:
    """收集真正需要提交的文件列表（必须存在且不被 .gitignore 忽略）。"""
    # 核心 3 个 JSON 文件；.bak 文件被 .gitignore 忽略，不进 repo。
    # CSV / metadata 也被 .gitignore 忽略（仅本地数据缓存），不提交。
    base_files = [
        "data.json",
        "link-stats.json",
        "ad_id_details.json",
    ]
    files = [f for f in base_files if (REPO_DIR / f).exists()]
    # 去重
    seen = set()
    uniq = []
    for f in files:
        if f not in seen:
            seen.add(f)
            uniq.append(f)
    return uniq


def _github_api_request(method: str, path: str, json_body=None, timeout=60, retries=3):
    """调用 GitHub REST API，返回响应 JSON。失败抛 RuntimeError。"""
    if not GITHUB_TOKEN:
        raise RuntimeError("GITHUB_TOKEN is required for the GitHub API fallback")
    url = f"{GITHUB_API_BASE}{path}"
    last_err = None
    for i in range(1, retries + 1):
        try:
            r = requests.request(
                method, url,
                headers=GITHUB_API_HEADERS,
                json=json_body,
                timeout=timeout,
            )
            if r.status_code >= 400:
                raise RuntimeError(
                    f"GitHub API {method} {path} HTTP {r.status_code}: {r.text[:300]}"
                )
            return r.json() if r.text.strip() else {}
        except Exception as e:
            last_err = e
            print(f"    [gh-api] {method} {path} attempt {i}/{retries} failed: {e}")
            if i < retries:
                time.sleep(3)
    raise last_err


def _github_api_push(files_to_add: list, commit_msg: str) -> str:
    """通过 GitHub REST API 完成 commit + push，返回新的 commit SHA。"""
    print("    [fallback] 使用 GitHub REST API 完成 push ...")

    # a. 获取当前 main 的 SHA
    ref = _github_api_request("GET", f"/git/ref/heads/{GITHUB_BRANCH}")
    head_sha = ref["object"]["sha"]
    print(f"    [fallback] 当前 head SHA: {head_sha}")

    # b. 获取 base tree SHA
    head_commit = _github_api_request("GET", f"/git/commits/{head_sha}")
    base_tree_sha = head_commit["tree"]["sha"]
    print(f"    [fallback] base tree SHA: {base_tree_sha}")

    # c. 为每个文件创建 blob
    tree_entries = []
    for fname in files_to_add:
        fpath = REPO_DIR / fname
        if not fpath.exists():
            print(f"    [fallback] 跳过不存在的文件: {fname}")
            continue
        content = fpath.read_bytes()
        b64 = base64.b64encode(content).decode("ascii")
        blob = _github_api_request("POST", "/git/blobs", json_body={
            "content": b64,
            "encoding": "base64",
        })
        blob_sha = blob["sha"]
        tree_entries.append({
            "path": fname,
            "mode": "100644",
            "type": "blob",
            "sha": blob_sha,
        })
        print(f"    [fallback] blob {fname} -> {blob_sha[:12]} ({len(content)} bytes)")

    if not tree_entries:
        raise RuntimeError("[fallback] 没有文件可以提交")

    # d. 创建新 tree
    new_tree = _github_api_request("POST", "/git/trees", json_body={
        "base_tree": base_tree_sha,
        "tree": tree_entries,
    })
    new_tree_sha = new_tree["sha"]
    print(f"    [fallback] 新 tree SHA: {new_tree_sha}")

    # e. 创建 commit
    new_commit = _github_api_request("POST", "/git/commits", json_body={
        "message": commit_msg,
        "parents": [head_sha],
        "tree": new_tree_sha,
    })
    new_commit_sha = new_commit["sha"]
    print(f"    [fallback] 新 commit SHA: {new_commit_sha}")

    # f. 更新 ref
    _github_api_request("PATCH", f"/git/refs/heads/{GITHUB_BRANCH}", json_body={
        "sha": new_commit_sha,
        "force": False,
    })
    print(f"    [fallback] ref {GITHUB_BRANCH} 已更新到 {new_commit_sha}")

    # 更新本地 ref，保持本地与远端一致
    ref_path = REPO_DIR / ".git" / "refs" / "heads" / GITHUB_BRANCH
    try:
        ref_path.write_text(new_commit_sha + "\n", encoding="utf-8")
    except Exception as e:
        print(f"    [fallback] 更新本地 ref 失败（非致命）: {e}")

    return new_commit_sha


def git_push(agg: dict):
    print("[6/6] git add / commit / push ...")
    files_to_add = _collect_files_to_push()
    print(f"    待提交文件: {files_to_add}")

    # 通用 git 配置
    _git_run(["config", "user.email", "data-pipeline@novelflow.app"])
    _git_run(["config", "user.name", "data-pipeline-bot"])
    _git_run(["config", "http.lowSpeedLimit", "0"])
    _git_run(["config", "http.lowSpeedTime", "300"])
    _git_run(["config", "http.postBuffer", "524288000"])
    _git_run(["config", "http.version", "HTTP/1.1"])

    # 清理可能遗留的 index.lock
    lock_path = REPO_DIR / ".git" / "index.lock"
    if lock_path.exists():
        try:
            lock_path.unlink()
        except Exception:
            pass

    # ----- 1. 先尝试 git CLI 路径（含重试） -----
    cli_ok = False
    fetch_failed = False
    push_failed = False
    try:
        # fetch（重试4次）
        try:
            _git_retry_net(["fetch", "origin", GITHUB_BRANCH])
        except Exception as e:
            fetch_failed = True
            raise RuntimeError(f"git fetch 重试耗尽: {e}") from e

        # reset 到远端基线
        local_head = _git_run(["rev-parse", "HEAD"], check=True).stdout.strip()
        remote_head = _git_run(["rev-parse", f"origin/{GITHUB_BRANCH}"], check=True).stdout.strip()
        if local_head != remote_head:
            raise RuntimeError(
                "Local checkout is not at origin/"
                f"{GITHUB_BRANCH}; refusing to overwrite or reset local work"
            )

        # 再次兜底清理 lock
        if lock_path.exists():
            try:
                lock_path.unlink()
            except Exception:
                pass

        # add + commit
        for f in files_to_add:
            _git_run(["add", f])
        st = _git_run(["status", "--porcelain"])
        staged = [l for l in st.stdout.splitlines() if l and not l.startswith("??")]
        if not staged:
            print("    没有新的变更需要提交")
            return False, agg
        _git_run(["commit", "-m", GIT_COMMIT_MSG])

        # push（重试4次）
        try:
            push_r = _git_retry_net(["push", "origin", GITHUB_BRANCH])
        except Exception as e:
            push_failed = True
            raise RuntimeError(f"git push 重试耗尽: {e}") from e

        print("    push 成功:", push_r.stdout.strip()[-200:] or "(no output)")
        cli_ok = True
        return True, agg

    except Exception as cli_err:
        if cli_ok:
            raise
        # 如果不是因为 fetch/push 网络问题失败，直接抛出（保持原有语义）
        if not (fetch_failed or push_failed):
            raise
        print(f"    git CLI 路径失败（fetch_failed={fetch_failed}, push_failed={push_failed}）: {cli_err}")
        # 继续走 fallback ...

    # ----- 2. Fallback: GitHub REST API -----
    # The REST fallback uses the same already-validated output files.
    try:
        # 若 fetch 成功但 push 失败，本地已经 add+commit 过，index 状态可能脏；
        # 检查是否有待提交变更，如果没有（即已经 commit 完了只是 push 失败），直接把当前文件推上去即可
        # （blob 内容是最新的，API 会基于 head_sha 创建新 commit）。
        new_sha = _github_api_push(files_to_add, GIT_COMMIT_MSG)
        print(f"    push 成功 (via GitHub API): {new_sha}")
        # 返回当前聚合结果（main() 传进来的那个 agg）；注意 git_push 原本返回 agg，
        # fallback 路径我们没再聚合一遍，返回 None 让调用方用外部的 agg
        return True, None
    except Exception as api_err:
        raise RuntimeError(
            f"git CLI 失败且 GitHub API fallback 也失败。git_err={cli_err}; api_err={api_err}"
        ) from api_err


# ============ 验证统计 ============
def validate(agg: dict) -> dict:
    s = agg["stats"]
    # Eliza_Star / Eliza Stellar 合并验证
    eliza = agg["users"].get("eliza_stellar")
    eliza_stats = None
    if eliza:
        eliza_stats = {
            "dn": eliza["subscription_revenue_dn"],
            "uv": eliza["link_visits"],
            "new": eliza["new_users"],
        }
    # 未映射 top10 by dn
    ad_stats = agg["ad_stats"]
    unmapped_list = []
    for ad_id, ast in ad_stats.items():
        if not ast.get("koc_username_canon"):
            unmapped_list.append((ad_id, ast["channel"], ast["dn_income"], ast["pull_uv"], ast["new_users"], ast["book_name"]))
    unmapped_list.sort(key=lambda x: -x[2])
    return {
        "summary": s,
        "eliza_merged": eliza_stats,
        "unmapped_top10": unmapped_list[:10],
        "unmapped_total_dn": round(sum(x[2] for x in unmapped_list), 2),
    }


# ============ 主入口 ============
def main():
    if "--push" in sys.argv:
        raise SystemExit("This handoff copy cannot publish production reports.")
    result_mode = sys.argv[1] if len(sys.argv) > 1 else "notify"
    no_push = "--push" not in sys.argv

    try:
        validate_runtime_config()
        # 智能选择模式：如果本地CSV存在且覆盖>=120天历史，用incremental；否则fallback到full重建
        csv_mode = "incremental"
        try:
            import csv as _csv
            from pathlib import Path as _P
            _dt_csv = REPO_DIR / "unified_funnel_dt_adid.csv"
            if _dt_csv.exists():
                with open(_dt_csv) as _f:
                    _r = _csv.DictReader(_f)
                    _dates = set()
                    for _row in _r:
                        if _row.get("dt"):
                            _dates.add(_row["dt"])
                if _dates:
                    _dmin, _dmax = min(_dates), max(_dates)
                    from datetime import date as _date
                    _d1 = _date.fromisoformat(_dmin)
                    _d2 = _date.fromisoformat(_dmax)
                    _span = (_d2 - _d1).days
                    if _span < 120:
                        print(f"    [smart-mode] 本地CSV仅覆盖{_dmin}~{_dmax}({_span}天)<120天，自动fallback到full重建")
                        csv_mode = "full"
                    else:
                        print(f"    [smart-mode] 本地CSV覆盖{_dmin}~{_dmax}({_span}天)，刷新滚动历史窗口")
            else:
                print(f"    [smart-mode] 本地CSV不存在，使用full重建")
                csv_mode = "full"
        except Exception as _e:
            print(f"    [smart-mode] 检测失败({_e})，fallback到full")
            csv_mode = "full"
        mapping = load_production_mapping()
        refresh_unified_csv(csv_mode, backfill="--backfill" in sys.argv)
        rows, dmin, dmax = load_csv_rows()
        agg = aggregate(rows, mapping, dmin, dmax)
        write_outputs(agg)
        pushed = False
        final_agg = agg
        if not no_push:
            pushed, ret_agg = git_push(agg)
            if ret_agg is not None:
                final_agg = ret_agg
        else:
            print("[6/6] --no-push 跳过 git push")

        v = validate(final_agg)
        s = v["summary"]

        # 构造 message
        eliza = v["eliza_merged"] or {}
        eliza_line = ""
        if eliza:
            eliza_line = f"\n- Eliza 合并: dn=${eliza.get('dn')}, UV={eliza.get('uv')}, new={eliza.get('new')}"
        unmapped_top_lines = "\n".join(
            [f"  - {aid} ({ch}) dn=${dn:.2f} uv={uv:.0f} new={nw:.0f} {bk}"
             for aid, ch, dn, uv, nw, bk in v["unmapped_top10"]]
        )
        message = (
            f"[主人](at://owner) 统一数据管道已执行完成。\n"
            f"- 日期范围: {final_agg['date_min']} ~ {final_agg['date_max']}\n"
            f"- 总 ad_id: {s['total_ad_ids']}（映射 {s['mapped_ad_ids']}，未映射 {s['unmapped_ad_ids']}）\n"
            f"- 推广者数: {s['total_promoters']}\n"
            f"- 总 UV: {s['total_uv']:.0f}, 新增用户: {s['total_new']:.0f}, 总收入 dn: ${s['total_dn']:.2f}\n"
            f"- 未映射 ad_id dn合计: ${v['unmapped_total_dn']:.2f}\n"
            f"{eliza_line}\n"
            f"- Git push: {'成功' if pushed else ('跳过(--no-push)' if no_push else '无变更')}\n"
            f"\n未映射 ad_id Top10（按 dn 降序）:\n{unmapped_top_lines}"
        )

        print(message)
        print(json.dumps({
            "pushed": pushed,
            "stats": s,
            "eliza": eliza,
            "unmapped_top10": [
                {"ad_id": a, "channel": c, "dn": d, "uv": u, "new": n, "book": b}
                for a, c, d, u, n, b in v["unmapped_top10"]
            ],
            "output_files": [
                str(REPO_DIR / "data.json"),
                str(REPO_DIR / "link-stats.json"),
                str(REPO_DIR / "ad_id_details.json"),
            ],
        }, ensure_ascii=False))
    except Exception as e:
        import traceback
        traceback.print_exc()
        raise SystemExit(f"Pipeline failed: {type(e).__name__}: {e}") from e


if __name__ == "__main__":
    main()
