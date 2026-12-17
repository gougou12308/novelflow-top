import csv
import io
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from contextlib import redirect_stdout
import unittest


ROOT = Path(__file__).resolve().parents[1]


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class InviteDimensionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bridge = load_module("invite_bridge", "unified_funnel_data.py")
        cls.pipeline = load_module("invite_pipeline", "pipeline_unified_push.py")

    def test_funnel_transform_uses_report_media_source(self):
        invite = self.bridge.transform_funnel_row({
            "dt": "2026-07-21",
            "mediaSource": "邀请码",
            "adId": "90031",
            "pullUv": 3,
            "activeUv": 1,
            "newUv": 0,
            "dnIncome": 0,
        })
        code = self.bridge.transform_funnel_row({
            "dt": "2026-07-21",
            "mediaSource": "code",
            "adId": "90031",
            "pullUv": 1,
            "activeUv": 1,
            "newUv": 1,
            "dnIncome": 0,
        })
        self.assertEqual(invite["media_source"], "invite")
        self.assertEqual(invite["channel"], "invite")
        self.assertEqual(code["media_source"], "code")
        self.assertEqual(code["channel"], "code")

    def test_legacy_csv_rows_migrate_without_being_dropped(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "legacy.csv"
            with path.open("w", newline="", encoding="utf-8") as handle:
                writer = csv.DictWriter(handle, fieldnames=["dt", "ad_id", "source", "channel", "pull_uv"])
                writer.writeheader()
                writer.writerow({
                    "dt": "2026-07-20", "ad_id": "90031", "source": "codefunnel",
                    "channel": "code", "pull_uv": "1",
                })
            rows = self.bridge.load_existing_csv(path)
        self.assertEqual(len(rows), 1)
        self.assertIn(("2026-07-20", "code", "90031"), rows)
        self.assertEqual(rows[("2026-07-20", "code", "90031")]["pull_uv"], "1")

    def test_code_and_invite_with_same_id_remain_separate_and_serializable(self):
        base = {
            "dt": "2026-07-21", "ad_id": "90031", "source": "codefunnel",
            "pull_uv": 0.0, "active_uv": 0.0, "new_uv": 0.0,
            "d0_income": 0.0, "d1_income": 0.0, "d3_income": 0.0,
            "d7_income": 0.0, "d14_income": 0.0, "d30_income": 0.0,
            "d90_income": 0.0, "dn_income": 0.0,
        }
        rows = [
            {**base, "media_source": "code", "channel": "code", "pull_uv": 1.0, "new_uv": 1.0},
            {**base, "media_source": "invite", "channel": "invite", "pull_uv": 3.0, "active_uv": 1.0},
        ]
        mapping = {
            ("code", "90031"): {
                "username_raw": "Old Owner", "username_canon": "old_owner",
                "book_name": "Old Book", "book_id": "a" * 24,
            },
            ("invite", "90031"): {
                "username_raw": "Invite Owner", "username_canon": "invite_owner",
                "book_name": "Invite Book", "book_id": "b" * 24,
            },
        }
        with redirect_stdout(io.StringIO()):
            result = self.pipeline.aggregate(rows, mapping, "2026-07-21", "2026-07-21")

        self.assertIn("90031", result["links"])
        self.assertIn("invite:90031", result["links"])
        self.assertEqual(result["links"]["90031"]["visits"], 1.0)
        self.assertEqual(result["links"]["invite:90031"]["visits"], 3.0)
        self.assertEqual(result["ad_ids"]["invite:90031"]["stats"]["active_uv"], 1.0)
        self.assertEqual(result["ad_ids"]["invite:90031"]["daily"][0]["active_uv"], 1.0)
        self.assertEqual(result["users"]["old_owner"]["link_visits"], 1.0)
        self.assertEqual(result["users"]["invite_owner"]["link_visits"], 3.0)
        self.assertEqual(result["by_promoter"]["invite_owner"]["invites"], ["90031"])
        json.dumps(result["ad_stats"])


if __name__ == "__main__":
    unittest.main()
