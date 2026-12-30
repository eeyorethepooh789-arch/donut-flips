// Fetches prices from the public Donut.Auction MCP endpoint, writes data.json,
// and posts new profitable flips to a Discord webhook when DISCORD_WEBHOOK_URL is set.
// Runs on Node 20+ (GitHub Actions) with no dependencies.

import { writeFile, readFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";

const API = "https://api.donut.auction/mcp";
const DATA_FILE = "data.json";
const ALERTS_FILE = "alerts.json";
const STATE_FILE = "data/alert-state.json";

const DEFAULT_ALERTS = {
  minProfitPerItem: 1000000,
  minProfitPerDay: 10000000,
  cooldownHours: 6,
  maxAlertsPerRun: 5,
};

async function callTool(name, args) {
  const res = await fetch(API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Donut.Auction API returned ${res.status} for ${name}`);
  const text = await res.text();

  // The endpoint answers with server-sent events. One event has the result.
  let msg = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      msg = JSON.parse(line.slice(5).trim());
    } catch {
      // ignore partial lines
    }
  }
  if (!msg) throw new Error(`No data in response for ${name}`);
  if (msg.error) throw new Error(`API error for ${name}: ${msg.error.message || "unknown"}`);
  const content = msg.result?.content?.[0]?.text;
  if (!content) throw new Error(`Empty result for ${name}`);
  return JSON.parse(content);
}

function compact(n) {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(abs >= 1e10 ? 1 : 2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(abs >= 1e8 ? 1 : 2)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

async function sendAlerts(flips) {
  const webhook = process.env.DISCORD_WEBHOOK_URL;
  if (!webhook) {
    console.log("No DISCORD_WEBHOOK_URL set. Skip Discord alerts.");
    return;
  }

  const config = { ...DEFAULT_ALERTS, ...(await readJson(ALERTS_FILE, {})) };
  const state = await readJson(STATE_FILE, {});
  const now = Date.now();
  const cooldownMs = config.cooldownHours * 3600 * 1000;

  // Remove old state entries.
  for (const [key, stamp] of Object.entries(state)) {
    if (now - Date.parse(stamp) > 7 * 24 * 3600 * 1000) delete state[key];
  }

  const fresh = [];
  for (const item of flips) {
    const id = item.url?.split("/").pop() || item.name;
    if (item.profit < config.minProfitPerItem) continue;
    if (item.profitPerDay < config.minProfitPerDay) continue;
    const last = state[id] ? Date.parse(state[id]) : 0;
    if (now - last < cooldownMs) continue;
    fresh.push({ id, item });
    if (fresh.length >= config.maxAlertsPerRun) break;
  }

  if (!fresh.length) {
    console.log("No new flips above the alert limits.");
  } else {
    const lines = fresh.map(({ item }) => {
      const sell = item.sellAs && item.sellAs !== "single" ? ` per ${item.sellAs}` : "";
      return (
        `**${item.name}**\n` +
        `Buy orders at **${compact(item.cost)}**${sell} → sell at **${compact(item.sellPrice)}**${sell}\n` +
        `Profit **${compact(item.profit)}**${sell} · est. **${compact(item.profitPerDay)}/day** · [item page](${item.url})`
      );
    });
    const body = {
      username: "Donut Flips",
      content: `Best flips right now (${fresh.length}):`,
      embeds: lines.map((description) => ({
        description,
        color: 0xf5a524,
      })),
    };
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      console.error(`Discord webhook failed: ${res.status} ${await res.text()}`);
    } else {
      for (const { id } of fresh) state[id] = new Date(now).toISOString();
      console.log(`Posted ${fresh.length} Discord alert(s).`);
    }
  }

  await mkdir("data", { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

async function main() {
  const [flipsRes, marketRes] = await Promise.all([
    callTool("get_profits", { kind: "flips", limit: 25 }),
    callTool("get_market", { sort: "volume", limit: 50 }),
  ]);

  const flips = flipsRes.items || [];
  const market = marketRes.items || [];

  const data = {
    updatedAt: new Date().toISOString(),
    pricesFrom: flipsRes.pricesFrom || marketRes.pricesFrom || null,
    source: "https://donut.auction",
    totals: {
      volumePerDay: marketRes.totalVolumePerDay ?? null,
      listings: marketRes.totalListings ?? null,
      items: marketRes.count ?? market.length,
    },
    flips,
    market,
  };

  await writeFile(DATA_FILE, JSON.stringify(data, null, 2) + "\n");
  console.log(`Wrote ${DATA_FILE}: ${flips.length} flips, ${market.length} market items.`);

  await sendAlerts(flips);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
