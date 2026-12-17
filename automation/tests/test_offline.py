import ast
import os
from pathlib import Path
import re
import subprocess
import sys
import unittest
import yaml


ROOT = Path(__file__).resolve().parents[1]
PYTHON_FILES = [ROOT / "pipeline_unified_push.py", ROOT / "unified_funnel_data.py"]


class OfflineSafetyTests(unittest.TestCase):
    def test_python_sources_parse(self):
        for path in PYTHON_FILES:
            ast.parse(path.read_text(encoding="utf-8"), filename=str(path))

    def test_sources_have_no_old_runtime_or_literal_token_patterns(self):
        forbidden = [
            r"codeact_sdk",
            r"/app/data/",
            r"ghp_[A-Za-z0-9]+",
            r"github_pat_[A-Za-z0-9_]+",
            r"password=[^<{\s]",
        ]
        text = "\n".join(path.read_text(encoding="utf-8") for path in PYTHON_FILES)
        for pattern in forbidden:
            self.assertIsNone(re.search(pattern, text, re.IGNORECASE), pattern)

    def test_pipeline_fails_closed_before_network_without_configuration(self):
        env = {
            key: value
            for key, value in os.environ.items()
            if key not in {
                "NOVELFLOW_ATTRIBUTION_FILE",
                "OIDC_USERNAME",
                "OIDC_PASSWORD",
            }
        }
        result = subprocess.run(
            [sys.executable, str(ROOT / "pipeline_unified_push.py"), "--no-push"],
            cwd=ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Missing required environment variables", result.stderr)

    def test_workflow_has_one_serialized_two_hour_production_schedule(self):
        workflow_path = ROOT / ".github" / "workflows" / "pipeline.yml"
        workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
        triggers = workflow.get("on", workflow.get(True, {}))

        self.assertEqual(triggers["schedule"], [
            {"cron": "47 0,2,6-22/2 * * *"}, {"cron": "47 4 * * *"},
        ])
        self.assertEqual(workflow["concurrency"]["cancel-in-progress"], False)
        self.assertEqual(workflow["permissions"]["contents"], "read")
        self.assertIn("pull_request", triggers)
        validation = workflow["jobs"]["validate"]
        self.assertEqual(validation["timeout-minutes"], 10)
        self.assertTrue(any(step.get("name") == "Run offline safety tests" for step in validation["steps"]))
        job = workflow["jobs"]["pipeline"]
        self.assertEqual(job["if"], "github.event_name != 'pull_request'")
        self.assertEqual(job["needs"], "validate")
        self.assertEqual(job["timeout-minutes"], 90)

        pipeline_step = next(step for step in job["steps"] if step["name"] == "Run pipeline")
        self.assertIn("vars.NOVELFLOW_SCHEDULE_ENABLED == 'true'", pipeline_step["run"])
        self.assertIn("github.event_name == 'workflow_dispatch'", pipeline_step["run"])
        self.assertIn("github.event.schedule == '47 4 * * *'", pipeline_step["run"])
        checkout_step = next(step for step in job["steps"] if step["name"] == "Check out dashboard")
        self.assertEqual(checkout_step["with"]["ssh-key"], "${{ secrets.DASHBOARD_DEPLOY_KEY }}")
        cache_step = next(step for step in job["steps"] if step["name"] == "Restore pipeline cache")
        self.assertIn("unified_funnel_dt_adid.csv", cache_step["with"]["path"])
        self.assertNotIn("GITHUB_TOKEN", pipeline_step["env"])
        self.assertIn("NOVELFLOW_ATTRIBUTION_FILE", pipeline_step["env"])
        self.assertNotIn("UPSTASH_URL", pipeline_step["env"])
        export_step = next(step for step in job["steps"] if step["name"] == "Read production attribution")
        self.assertIn("StrictHostKeyChecking=yes", export_step["run"])


if __name__ == "__main__":
    unittest.main()
