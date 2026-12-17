// Keep the handoff independent of the production delivery process.
const {readFileSync, existsSync} = require('node:fs');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const assert = require('node:assert/strict');
const tracked = new Set(execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean));
for (const file of tracked) {
  assert.doesNotMatch(file, /(?:^|\/)(?:\.env.*|.*\.(?:pem|key|csv|sqlite|rdb)|(?:data|submissions|users|campaign_config|link-stats|ad_id_details|unified_funnel_.*)\.json)$/i);
  assert.ok(!file.startsWith('.github/workflows/') || file === '.github/workflows/check.yml', file);
}
for (const app of ['dashboard','admin']) {
  for (const file of require('../'+app+'/runtime/static.json')) {
    assert.ok(tracked.has(app+'/'+file), 'Missing static file '+file);
  }
}
for (const [name,digest] of Object.entries(require('../admin/api/_lib/dashboard-shared/manifest.json'))) {
  for (const dir of ['dashboard/api/_lib','admin/api/_lib/dashboard-shared']) {
    assert.equal(createHash('sha256').update(readFileSync(dir+'/'+name)).digest('hex'),digest,dir+'/'+name);
  }
}
for (const doc of [...tracked].filter(p=>p.endsWith('.md'))) {
  for (const [,target] of readFileSync(doc,'utf8').matchAll(/(?:\]\(|\b(?:href|src|srcset)=")([^)#\s"]+)/g)) {
    if (/^https?:/.test(target)) continue;
    const path = require('node:path').join(require('node:path').dirname(doc), target);
    assert.ok(existsSync(path) && (tracked.has(path) || [...tracked].some(p=>p.startsWith(path+'/'))),path);
  }
}
console.log('Source layout, static assets, shared wallet code and local documentation links verified.');
