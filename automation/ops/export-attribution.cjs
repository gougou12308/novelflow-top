"use strict";

// Forced SSH command on the production server. Export only attribution fields.
const fs = require("node:fs");
const { executeKvCommand } = require("/opt/novelflow/admin/api/_lib/kv-rest");

const config = JSON.parse(fs.readFileSync("/etc/novelflow/admin.json", "utf8"));
const command = (...args) => executeKvCommand(config.KV_REST_API_URL, config.KV_REST_API_TOKEN, args);
const parseRecord = value => {
  const record = typeof value === "string" ? JSON.parse(value) : value;
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("Invalid attribution record");
  }
  return record;
};
const pick = (record, fields) => Object.fromEntries(fields.map(key => [key, record[key]]));

function readChannel(owner, value) {
  const encoded = typeof value === "string" && /^%7b/i.test(value);
  return {
    owner: /%[0-9a-f]{2}/i.test(owner) ? decodeURIComponent(owner) : owner,
    ...pick(parseRecord(encoded ? decodeURIComponent(value) : value), ["channelNameId"]),
  };
}

async function readHash(key) {
  const pairs = await command("HGETALL", key);
  if (!Array.isArray(pairs) || pairs.length % 2 !== 0) {
    throw new Error("Invalid attribution hash");
  }
  return Array.from({ length: pairs.length / 2 }, (_, i) => [pairs[i * 2], pairs[i * 2 + 1]]);
}

async function readEquity() {
  const keys = new Set();
  let cursor = "0";
  let pages = 0;
  do {
    if (++pages > 1000) throw new Error("Equity scan did not finish");
    const result = await command("SCAN", cursor, "MATCH", "nf_equity_code:*", "COUNT", "1000");
    if (!Array.isArray(result) || !Array.isArray(result[1])) throw new Error("Invalid equity scan");
    cursor = String(result[0]);
    for (const key of result[1]) keys.add(key);
  } while (cursor !== "0");

  const list = [...keys].sort();
  const equity = [];
  for (let index = 0; index < list.length; index += 200) {
    const batch = list.slice(index, index + 200);
    const values = await command("MGET", ...batch);
    if (!Array.isArray(values) || values.length !== batch.length) throw new Error("Invalid equity records");
    values.forEach((value, position) => {
      if (value === null) return;
      equity.push({
        owner: batch[position].slice("nf_equity_code:".length),
        ...pick(parseRecord(value), ["code", "bookId", "bookTitle", "status"]),
      });
    });
  }
  return equity;
}

async function main() {
  const [submitted, channelRecords, equity] = await Promise.all([
    readHash("nf_subs"), readHash("nf_cps_channels"), readEquity(),
  ]);
  const submissions = submitted.filter(([key]) => !key.startsWith("_pending_")).map(([, value]) =>
    pick(parseRecord(value), ["discordUsername", "username", "status", "linkId", "code",
      "inviteCode", "matchedBookName", "bookName", "bookId"]));
  const channels = channelRecords.map(([owner, value]) => readChannel(owner, value));
  process.stdout.write(JSON.stringify({ source: "novelflow-production", submissions, channels, equity }));
}

main().catch(() => {
  console.error("Production attribution export failed");
  process.exitCode = 1;
});
