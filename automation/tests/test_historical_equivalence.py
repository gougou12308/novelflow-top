import importlib.util
import hashlib
import os
import io
import json
import unittest
from contextlib import redirect_stdout
from pathlib import Path


AUTOMATION_ROOT = Path(__file__).resolve().parents[1]
SNAPSHOT_DASHBOARD = Path(os.environ.get("NF_HISTORY_DIR") or AUTOMATION_ROOT / "private-history")
CURRENT_PIPELINE = AUTOMATION_ROOT / "pipeline_unified_push.py"
EXPECTED_AGGREGATE_SHA256 = (
    "47d18fd3e1719543192ff9cc5ce2c2ca99b66ba4e8e5e967c82382b4699ec856"
)


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot import module from {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def point_at_snapshot(module) -> None:
    module.REPO_DIR = SNAPSHOT_DASHBOARD
    module.UNIFIED_CSV = SNAPSHOT_DASHBOARD / "unified_funnel_dt_adid.csv"
    module.SUBMISSIONS_JSON = SNAPSHOT_DASHBOARD / "submissions.json"
    module.CAMPAIGN_CONFIG_JSON = SNAPSHOT_DASHBOARD / "campaign_config.json"
    module.PROMOTER_DETAIL_JSON = (
        SNAPSHOT_DASHBOARD / "promoter_income_detail_20260201_20260705.json"
    )


def without_volatile_timestamps(value):
    if isinstance(value, dict):
        return {
            key: without_volatile_timestamps(item)
            for key, item in value.items()
            if key != "last_updated"
        }
    if isinstance(value, list):
        return [without_volatile_timestamps(item) for item in value]
    if isinstance(value, set):
        return sorted(without_volatile_timestamps(item) for item in value)
    return value


class HistoricalEquivalenceTests(unittest.TestCase):
    def test_current_aggregation_matches_the_verified_historical_result(self):
        required = [
            SNAPSHOT_DASHBOARD / "unified_funnel_dt_adid.csv",
            SNAPSHOT_DASHBOARD / "submissions.json",
            SNAPSHOT_DASHBOARD / "campaign_config.json",
        ]
        if not all(path.is_file() for path in required):
            self.skipTest("Local handover snapshot is not available")

        current = load_module("novelflow_current_pipeline", CURRENT_PIPELINE)
        point_at_snapshot(current)

        with redirect_stdout(io.StringIO()):
            current_rows, current_min, current_max = current.load_csv_rows()
            current_mapping = current.load_mapping_from_campaign_config(
                current.load_mapping_from_local({})
            )
            current_result = current.aggregate(
                current_rows, current_mapping, current_min, current_max
            )

        canonical = json.dumps(
            without_volatile_timestamps(current_result),
            ensure_ascii=True,
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
        actual = hashlib.sha256(canonical).hexdigest()
        self.assertEqual(actual, EXPECTED_AGGREGATE_SHA256)


if __name__ == "__main__":
    unittest.main()
