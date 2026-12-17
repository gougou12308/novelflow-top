"""Replay one fictitious book through the real attribution and wallet functions."""
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'automation'))
import pipeline_unified_push as pipeline
from unified_funnel_data import transform_funnel_row, write_dt_adid_csv

day = '2026-09-10'
link, code = 'deaf00000000000000000001', '70001'
with tempfile.TemporaryDirectory() as tmp:
    directory = Path(tmp)
    pipeline.ATTRIBUTION_FILE = directory / 'demo.json'
    pipeline.SUBMISSIONS_JSON = directory / 'empty-submissions.json'
    pipeline.CAMPAIGN_CONFIG_JSON = directory / 'empty-config.json'
    pipeline.ATTRIBUTION_FILE.write_text(json.dumps({
        'source':'novelflow-production', 'channels':[], 'equity':[],
        'submissions':[{'status':'completed','discordUsername':'demo','bookId':'demo-book',
                        'matchedBookName':'Demo Book','linkId':link,'code':code}],
    }))
    with redirect_stdout(io.StringIO()):
        mapping = pipeline.load_production_mapping()
        rows = [transform_funnel_row({'dt':day,'mediaSource':source,'adId':asset,
                'pullUv':3,'activeUv':2,'newUv':1,'dnIncome':income})
                for source,asset,income in [('link',link,8),('code',code,2)]]
        pipeline.UNIFIED_CSV = directory / 'demo.csv'
        write_dt_adid_csv(pipeline.UNIFIED_CSV, rows)
        parsed, first, last = pipeline.load_csv_rows()
        result = pipeline.aggregate(parsed, mapping, first, last)
    snapshot = {k:result[k] for k in ('by_promoter','ad_ids')}
    snapshot['date_range'] = {'from':day, 'to':day}
    subprocess.run(['node','scripts/demo-wallet.cjs'],cwd=ROOT,input=json.dumps(snapshot),text=True,check=True)
