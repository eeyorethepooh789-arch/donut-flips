// Fetches prices from the public Donut.Auction MCP endpoint, writes data.json,
// and posts flip panels to a Discord webhook when DISCORD_WEBHOOK_URL is set.
// Runs on Node 20+ (GitHub Actions) with no dependencies.

import { writeFile, readFile, mkdir } from "node:fs/promises";

const API = "https://api.donut.auction/mcp";
const DATA_FILE = "data.json";
const ALERTS_FILE = "alerts.json";
const STATE_FILE = "data/alert-state.json";

const DEFAULT_ALERTS = {
  minProfitPerItem: 1000000,
  minProfitPerDay: 10000000,
  cooldownMinutes: 30,
  panelsPerGroup: 3,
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
  const cooldownMinutes = config.cooldownMinutes ?? (Number(config.cooldownHours) || 0) * 60;
  const cooldownMs = cooldownMinutes * 60 * 1000;

  // Remove old state entries.
  for (const [key, stamp] of Object.entries(state)) {
    if (now - Date.parse(stamp) > 7 * 24 * 3600 * 1000) delete state[key];
  }

  const entries = flips.map((item) => {
    const id = item.url?.split("/").pop() || item.name;
    const cost = Number(item.cost) || 0;
    const margin = cost > 0 ? (item.profit / cost) * 100 : 0;
    return { id, item, margin };
  });

  const isFresh = ({ id }) => {
    const last = state[id] ? Date.parse(state[id]) : 0;
    return now - last >= cooldownMs;
  };

  const perGroup = Math.max(1, Math.min(3, Number(config.panelsPerGroup) || 3));

  // Group 1: flips that pass both profit limits, best estimated profit per day first.
  const profitPicks = entries
    .filter((e) => e.item.profit >= config.minProfitPerItem && e.item.profitPerDay >= config.minProfitPerDay && isFresh(e))
    .sort((a, b) => b.item.profitPerDay - a.item.profitPerDay)
    .slice(0, perGroup);

  // Group 2: best percentage margin (profit / cost). Do not repeat an item from group 1.
  const taken = new Set(profitPicks.map((e) => e.id));
  const marginPicks = entries
    .filter((e) => e.item.profit > 0 && e.margin > 0 && !taken.has(e.id) && isFresh(e))
    .sort((a, b) => b.margin - a.margin)
    .slice(0, perGroup);

  const describe = (e) => {
    const item = e.item;
    const per = item.sellAs && item.sellAs !== "single" ? ` per ${item.sellAs}` : " each";
    return (
      `Buy orders **${compact(item.cost)}**${per} → sell at **${compact(item.sellPrice)}**${per}\n` +
      `Profit **${compact(item.profit)}**${per} · margin **${e.margin.toFixed(1)}%**\n` +
      `Est. **${compact(item.profitPerDay)}/day** · [item page](${item.url})`
    );
  };

  const embeds = [
    ...profitPicks.map((e, i) => ({
      title: e.item.name,
      description: `**Best profit #${i + 1}**\n${describe(e)}`,
      color: 0xf5a524,
    })),
    ...marginPicks.map((e, i) => ({
      title: e.item.name,
      description: `**Best margin #${i + 1}**\n${describe(e)}`,
      color: 0x5ddb9a,
    })),
  ];

  if (!embeds.length) {
    console.log("No flips to alert this run.");
  } else {
    const body = {
      username: "Donut Flips",
      content: `Best flips right now · ${profitPicks.length} profit · ${marginPicks.length} margin`,
      embeds,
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
      for (const e of [...profitPicks, ...marginPicks]) state[e.id] = new Date(now).toISOString();
      console.log(`Posted ${profitPicks.length} profit panel(s) and ${marginPicks.length} margin panel(s).`);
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
