import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import pipeline_unified_push as publisher
import unified_funnel_data as source


class DailySyncTests(unittest.TestCase):
    def test_legacy_backfill_reads_contiguous_small_windows(self):
        with patch.object(source, "http_post", return_value={"data": []}) as post:
            source.fetch_putreport("test", "2026-02-25", "2026-03-09")
        windows = [call.args[2]["filters"]["date"] for call in post.call_args_list]
        self.assertEqual([(item["from"], item["to"]) for item in windows],
                         [("2026-02-25", "2026-03-03"), ("2026-03-04", "2026-03-09")])

    def test_retains_assets_with_new_users_or_cohort_income_without_pulls(self):
        for field in ("newUv", "activeUv", "attNewUv", "d14Income"):
            with self.subTest(field=field):
                row = {"adId": "0012", "dt": "2026-12-04", "mediaSource": "code", field: 1}
                self.assertEqual(source.transform_funnel_row(row)["ad_id"], "0012")
        row = {"adId": "0012", "dt": "2026-12-04", "mediaSource": "code"}
        self.assertIsNone(source.transform_funnel_row(row))

    def test_fetches_remaining_pages_when_server_caps_page_size(self):
        def page(ad_id, channel):
            return {"data": {"total": 2, "list": [
                {"dt": "2026-12-04", "adId": ad_id, "mediaSource": channel},
            ]}}
        with patch.object(source, "http_post", side_effect=[page("0012", "code"), page("0012", "invite")]):
            rows = source.fetch_code_funnel("test", "2026-12-04", "2026-12-04")
        self.assertEqual([row["mediaSource"] for row in rows], ["code", "invite"])

    def test_rejects_partial_and_duplicate_pages(self):
        row = {"dt": "2026-12-04", "adId": "0012", "mediaSource": "code"}
        page = {"data": {"total": 2, "list": [row]}}
        for second_page in ({"data": {"total": 2, "list": []}}, page):
            with self.subTest(second_page=second_page):
                with patch.object(source, "http_post", side_effect=[page, second_page]):
                    with self.assertRaises(RuntimeError):
                        source.fetch_code_funnel("test", "2026-12-04", "2026-12-04")

    def test_splits_large_date_ranges_before_paging(self):
        def day(date, total):
            return {"data": {"total": total, "list": [
                {"dt": date, "adId": "0012", "mediaSource": "code"},
            ]}}
        with patch.object(source, "http_post", side_effect=[
            day("2026-12-04", 2), day("2026-12-04", 1), day("2026-12-05", 1),
        ]) as post:
            rows = source.fetch_code_funnel("test", "2026-12-04", "2026-12-05")
        self.assertEqual([row["dt"] for row in rows], ["2026-12-04", "2026-12-05"])
        self.assertEqual([call.args[2]["pageIndex"] for call in post.call_args_list], [1, 1, 1])

    def test_current_attribution_combines_aliases_and_leaves_conflicts_unassigned(self):
        snapshot = {
            "source": "novelflow-production",
            "submissions": [
                {"discordUsername": "Eliza Star", "linkId": "new-link", "code": "0012"},
                {"username": "Eliza Stellar", "linkId": "other-link", "code": "0012"},
                {"username": "Different User", "code": "9999"},
                {"username": "Eliza Stellar", "code": "9999"},
                {"username": "Eliza Stellar", "code": "7777", "status": "pending"},
            ],
            "equity": [{"owner": "Different User", "code": "0012", "bookId": "book"}],
            "channels": [],
        }
        with TemporaryDirectory() as root:
            path = Path(root) / "attribution.json"
            path.write_text(json.dumps(snapshot))
            with patch.multiple(publisher, ATTRIBUTION_FILE=str(path),
                                SUBMISSIONS_JSON=Path(root) / "missing",
                                CAMPAIGN_CONFIG_JSON=Path(root) / "missing"):
                mapping = publisher.load_production_mapping()
        self.assertEqual(mapping["link", "new-link"]["username_canon"], "eliza_stellar")
        self.assertEqual(mapping["code", "0012"]["username_canon"], "eliza_stellar")
        self.assertEqual(mapping["invite", "0012"]["username_canon"], "different_user")
        self.assertNotIn(("code", "9999"), mapping)
        self.assertNotIn(("code", "7777"), mapping)
