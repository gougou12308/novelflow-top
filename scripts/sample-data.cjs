// Minimal deterministic fixtures for offline checks. Never load a production export.
const fs = require('node:fs');
const path = require('node:path');
module.exports = function seed(dir) {
  const by_promoter = {}, ad_ids = {}, submissions = [];
  for (const owner of ['英语','ndidi2000','tom','cons_espher','xenomorphette']) {
    by_promoter[owner] = {display_name:owner, codes:[], links:[], total_dn:0};
  }
  const add = (owner,code,linkId,slug,report=true) => {
    submissions.push({discordUsername:owner,code,linkId,status:'completed',link:'https://social.novelplatform.vip/s/'+slug});
    if (!report) return;
    const p = by_promoter[owner];
    p.codes.push(code);
    p.links.push(linkId);
    for (const [id,channel,amount] of [[linkId,'link',2],[code,'code',0.5]]) {
      p.total_dn += amount;
      ad_ids[id] = {ad_id:id,channel,media_source:channel,username_canon:owner,username:owner,
        stats:{dn_income:amount,pull_uv:3,new_uv:1},daily:[{dt:'2026-09-10',dn_income:amount,pull_uv:3,new_uv:1}]};
    }
  };
  add('英语','18001','a'.repeat(24),'Demo01');
  add('英语','18002','b'.repeat(24),'Demo02');
  add('英语','18003','c'.repeat(24),'Demo03',false);
  add('ndidi2000','18004','d'.repeat(24),'Demo04');
  add('tom','18005','e'.repeat(24),'Demo05');
  add('cons_espher','18006','f'.repeat(24),'Demo06');
  add('xenomorphette','18007','1'.repeat(24),'Demo07');
  const report = {by_promoter,ad_ids,date_range:{from:'2026-09-10',to:'2026-09-10'},last_updated:'2026-09-11T00:00:00Z'};
  for(const [name,value] of Object.entries({'ad_id_details.json':report,'submissions.json':submissions})) {
    fs.writeFileSync(path.join(dir,name),JSON.stringify(value),{flag:'wx'});
  }
};
