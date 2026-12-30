// Donut Flips front end.
// Talks to the public Donut.Auction MCP endpoint from the browser (CORS is open).
// Falls back to data.json (written by the GitHub Actions workflow) when the API fails.

const API = "https://api.donut.auction/mcp";
const FALLBACK_URL = "data.json";
const WATCH_KEY = "donutflips.watchlist.v1";
const TAX = 0.02;

const state = {
  data: null,
  live: false,
  marketSort: "volume",
  marketItems: [],
  marketLoadedSort: null,
  watch: loadWatch(),
};

const $ = (sel) => document.querySelector(sel);

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function compact(n) {
  if (n == null || Number.isNaN(Number(n))) return "—";
  n = Number(n);
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e9) return sign + (abs / 1e9).toFixed(abs >= 1e10 ? 1 : 2) + "B";
  if (abs >= 1e6) return sign + (abs / 1e6).toFixed(abs >= 1e8 ? 1 : 2) + "M";
  if (abs >= 1e3) return sign + (abs / 1e3).toFixed(1) + "k";
  return sign + Math.round(abs).toLocaleString("en-US");
}

function full(n) {
  if (n == null || Number.isNaN(Number(n))) return "";
  return Math.round(Number(n)).toLocaleString("en-US");
}

function money(n) {
  const text = compact(n);
  return text === "—" ? text : `<span title="${full(n)} coins">${text}</span>`;
}

function signed(n, suffix = "") {
  if (n == null || Number.isNaN(Number(n))) return "—";
  n = Number(n);
  return (n > 0 ? "+" : "") + n.toFixed(1) + suffix;
}

function changeClass(n) {
  if (n == null || Number.isNaN(Number(n)) || Number(n) === 0) return "";
  return Number(n) > 0 ? "pos" : "neg";
}

function parsePrice(text) {
  if (!text) return null;
  const m = String(text).trim().toLowerCase().replace(/,/g, "").match(/^(\d+(?:\.\d+)?)\s*([kmb])?$/);
  if (!m) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[m[2]] || 1;
  const value = Number(m[1]) * mult;
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function loadWatch() {
  try {
    const raw = JSON.parse(localStorage.getItem(WATCH_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((x) => x && x.id) : [];
  } catch {
    return [];
  }
}

function saveWatch() {
  try {
    localStorage.setItem(WATCH_KEY, JSON.stringify(state.watch));
  } catch {
    // storage may be off; the list still works for this visit
  }
}

function normalize(raw) {
  const id = raw.id || (raw.url ? String(raw.url).split("/").pop() : null);
  const price = raw.price ?? raw.single?.price ?? null;
  const order = raw.bestOrder?.price ?? null;
  return {
    id,
    name: raw.name || "Unknown item",
    url: raw.url || (id ? `https://donut.auction/item/${id}` : "https://donut.auction"),
    price,
    order,
    change: raw.change24hPercent ?? null,
    sales: raw.salesPerDay ?? null,
  };
}

function spreadPercent(price, order) {
  if (price == null || order == null || order <= 0) return null;
  return ((price - order) / order) * 100;
}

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
  });
  if (!res.ok) throw new Error(`API returned ${res.status}`);
  const text = await res.text();
  let msg = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      msg = JSON.parse(line.slice(5).trim());
    } catch {
      // ignore partial lines
    }
  }
  if (!msg) throw new Error("Bad API response");
  if (msg.error) throw new Error(msg.error.message || "API error");
  const content = msg.result?.content?.[0]?.text;
  if (!content) throw new Error("Empty API result");
  return JSON.parse(content);
}

function setStatus(text) {
  const el = $("#status");
  if (!text) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.textContent = text;
}

function setBusy(busy) {
  const btn = $("#refresh");
  btn.disabled = busy;
  btn.textContent = busy ? "Loading…" : "Refresh";
}

function renderUpdated() {
  const el = $("#updated");
  const d = state.data;
  if (!d) {
    el.textContent = "Loading prices…";
    return;
  }
  const when = d.pricesFrom || d.updatedAt;
  const date = when ? new Date(when) : null;
  const valid = date && !Number.isNaN(date.getTime());
  const timeText = valid
    ? date.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : "unknown time";
  el.textContent = state.live
    ? `Prices from ${timeText} · live`
    : `Saved prices from ${timeText}`;
  el.title = when || "";
}

function renderStats() {
  const el = $("#stats");
  const d = state.data;
  if (!d) {
    el.innerHTML = "";
    return;
  }
  const totals = d.totals || {};
  const best = (d.flips || [])[0];
  const cards = [
    { label: "Best flip now", value: best ? compact(best.profitPerDay) + " / day est." : "—", sub: best ? best.name : "" },
    { label: "Market volume / day", value: money(totals.volumePerDay) },
    { label: "Listings now", value: totals.listings != null ? full(totals.listings) : "—" },
    { label: "Items tracked", value: totals.items != null ? full(totals.items) : "—" },
  ];
  el.innerHTML = cards.map((c) => `
    <div class="stat">
      <div class="label">${esc(c.label)}</div>
      <div class="value">${c.value}</div>
      ${c.sub ? `<div class="item-sub" title="${esc(c.sub)}">${esc(c.sub.length > 34 ? c.sub.slice(0, 33) + "…" : c.sub)}</div>` : ""}
    </div>
  `).join("");
}

function saveButton(item) {
  const on = state.watch.some((w) => w.id === item.id);
  return `<button class="save${on ? " on" : ""}" type="button" data-save-id="${esc(item.id)}"
    aria-label="${on ? "Remove from watchlist" : "Save to watchlist"}"
    title="${on ? "Saved. Click to remove." : "Save to watchlist"}">${on ? "★" : "☆"}</button>`;
}

function itemLink(item) {
  return `<a href="${esc(item.url)}" target="_blank" rel="noopener">${esc(item.name)}</a>`;
}

function renderFlips() {
  const body = $("#flips-body");
  const flips = state.data?.flips || [];
  if (!flips.length) {
    body.innerHTML = `<tr><td colspan="7" class="empty">No flip data right now.</td></tr>`;
    return;
  }
  body.innerHTML = flips.map((f) => {
    const item = normalize(f);
    const perUnit = f.sellAs && f.sellAs !== "single" ? `per ${esc(f.sellAs)}` : "per item";
    return `
      <tr>
        <td>
          <div class="item-name">${itemLink(item)}</div>
          <div class="item-sub">${perUnit} · ${full(f.listings)} listing${f.listings === 1 ? "" : "s"}</div>
        </td>
        <td class="num">${money(f.cost)}</td>
        <td class="num">${money(f.sellPrice)}</td>
        <td class="num pos">${money(f.profit)}</td>
        <td class="num pos">${money(f.profitPerDay)}</td>
        <td class="num">${f.salesPerDay != null ? Number(f.salesPerDay).toLocaleString("en-US", { maximumFractionDigits: 1 }) : "—"}</td>
        <td class="num">${saveButton(item)}</td>
      </tr>`;
  }).join("");
}

function renderMarket() {
  const body = $("#market-body");
  if (!state.marketItems.length) {
    body.innerHTML = `<tr><td colspan="8" class="empty">No market data right now.</td></tr>`;
    return;
  }
  const filter = $("#market-filter").value.trim().toLowerCase();
  const rows = state.marketItems
    .map(normalize)
    .filter((item) => !filter || item.name.toLowerCase().includes(filter));

  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="8" class="empty">No items match "${esc(filter)}". Try Deal check to search all items.</td></tr>`;
    return;
  }

  body.innerHTML = rows.map((item) => {
    const spread = spreadPercent(item.price, item.order);
    const spreadClass = spread == null ? "" : changeClass(spread);
    return `
      <tr>
        <td><div class="item-name">${itemLink(item)}</div></td>
        <td class="num">${money(item.price)}</td>
        <td class="num">${money(item.order)}</td>
        <td class="num ${spreadClass}">${spread == null ? "—" : signed(spread, "%")}</td>
        <td class="num ${changeClass(item.change)}">${item.change == null ? "—" : signed(item.change) + "%"}</td>
        <td class="num">${item.sales != null ? Number(item.sales).toLocaleString("en-US", { maximumFractionDigits: 1 }) : "—"}</td>
        <td class="num">${money(state.marketItems.find((m) => normalize(m).id === item.id)?.volumePerDay)}</td>
        <td class="num">${saveButton(item)}</td>
      </tr>`;
  }).join("");
}

function renderWatch() {
  const body = $("#watch-body");
  $("#watch-count").textContent = String(state.watch.length);
  if (!state.watch.length) {
    body.innerHTML = `<tr><td colspan="6" class="empty">Your watchlist is empty. Press ☆ on an item to save it.</td></tr>`;
    return;
  }
  body.innerHTML = state.watch.map((w) => {
    const spread = spreadPercent(w.price, w.order);
    return `
      <tr>
        <td>
          <div class="item-name">${itemLink(w)}</div>
          <div class="item-sub">${w.updatedAt ? "Updated " + esc(new Date(w.updatedAt).toLocaleString()) : "Not refreshed yet"}</div>
        </td>
        <td class="num">${money(w.price)}</td>
        <td class="num">${money(w.order)}</td>
        <td class="num ${spread == null ? "" : changeClass(spread)}">${spread == null ? "—" : signed(spread, "%")}</td>
        <td class="num ${changeClass(w.change)}">${w.change == null ? "—" : signed(w.change) + "%"}</td>
        <td class="num"><button class="save" type="button" data-remove-id="${esc(w.id)}" aria-label="Remove from watchlist" title="Remove">✕</button></td>
      </tr>`;
  }).join("");
}

function renderAll() {
  renderUpdated();
  renderStats();
  renderFlips();
  renderMarket();
  renderWatch();
}

async function loadMarket() {
  const sort = $("#market-sort").value;
  state.marketSort = sort;
  if (state.live) {
    try {
      const res = await callTool("get_market", { sort, limit: 50 });
      state.marketItems = res.items || [];
      state.marketLoadedSort = sort;
      if (state.data) {
        state.data.totals = {
          ...state.data.totals,
          volumePerDay: res.totalVolumePerDay ?? state.data.totals?.volumePerDay,
          listings: res.totalListings ?? state.data.totals?.listings,
          items: res.count ?? state.data.totals?.items,
        };
      }
      renderStats();
      renderMarket();
      return;
    } catch {
      setStatus("Could not load that market sort from the live API. Showing the saved list.");
    }
  }
  // Saved data is sorted by volume only; sort it as well as the fields allow.
  const list = [...(state.data?.market || [])].map(normalize);
  const key = {
    volume: (i) => i.sales ?? 0,
    spread: (i) => spreadPercent(i.price, i.order) ?? -Infinity,
    change: (i) => i.change ?? -Infinity,
    sales: (i) => i.sales ?? -Infinity,
    price: (i) => i.price ?? -Infinity,
    listings: (i) => i.price ?? -Infinity,
  }[sort] || (() => 0);
  list.sort((a, b) => key(b) - key(a));
  state.marketItems = list;
  renderMarket();
}

async function loadAll() {
  setBusy(true);
  setStatus("");
  try {
    const [flipsRes, marketRes] = await Promise.all([
      callTool("get_profits", { kind: "flips", limit: 25 }),
      callTool("get_market", { sort: state.marketSort, limit: 50 }),
    ]);
    state.data = {
      updatedAt: new Date().toISOString(),
      pricesFrom: flipsRes.pricesFrom || marketRes.pricesFrom || null,
      totals: {
        volumePerDay: marketRes.totalVolumePerDay ?? null,
        listings: marketRes.totalListings ?? null,
        items: marketRes.count ?? null,
      },
      flips: flipsRes.items || [],
      market: marketRes.items || [],
    };
    state.marketItems = state.data.market;
    state.marketLoadedSort = state.marketSort;
    state.live = true;
  } catch {
    state.live = false;
    try {
      const res = await fetch(FALLBACK_URL, { cache: "no-store" });
      if (!res.ok) throw new Error("no saved data");
      state.data = await res.json();
      state.marketItems = state.data.market || [];
      setStatus("Live prices are not available right now. Showing the last saved prices. Market sorting and Deal check need the live API.");
    } catch {
      state.data = null;
      state.marketItems = [];
      setStatus("Could not load prices. Check your internet connection, then press Refresh.");
    }
  }
  renderAll();
  setBusy(false);
}

function watchItem(item) {
  const entry = {
    id: item.id,
    name: item.name,
    url: item.url,
    price: item.price,
    order: item.order,
    change: item.change,
    updatedAt: new Date().toISOString(),
  };
  state.watch = state.watch.filter((w) => w.id !== item.id);
  state.watch.unshift(entry);
  saveWatch();
  renderAll();
}

function unwatchItem(id) {
  state.watch = state.watch.filter((w) => w.id !== id);
  saveWatch();
  renderAll();
}

async function refreshWatch() {
  if (!state.watch.length) return;
  const btn = $("#watch-refresh");
  if (!state.live) {
    setStatus("Watchlist refresh needs the live API. Check your connection and press Refresh.");
    return;
  }
  btn.disabled = true;
  btn.textContent = "Refreshing…";
  let failed = 0;
  const updated = await Promise.all(state.watch.map(async (w) => {
    try {
      const res = await callTool("get_item", { id: w.id });
      const item = normalize(res.item || {});
      return { ...w, price: item.price, order: item.order, change: item.change, updatedAt: new Date().toISOString() };
    } catch {
      failed += 1;
      return w;
    }
  }));
  state.watch = updated;
  saveWatch();
  renderWatch();
  btn.disabled = false;
  btn.textContent = "Refresh watchlist";
  if (failed) setStatus(`Could not refresh ${failed} item${failed === 1 ? "" : "s"}. Old prices stay visible.`);
}

function findWatchable(id) {
  const fromMarket = state.marketItems.map(normalize).find((i) => i.id === id);
  if (fromMarket) return fromMarket;
  const fromFlips = (state.data?.flips || []).map(normalize).find((i) => i.id === id);
  return fromFlips || null;
}

function verdictFor(item, price) {
  const auction = item.price;
  const order = item.order;
  if (price == null || (auction == null && order == null)) return null;
  const orderCost = order != null ? order * (1 + TAX) : null;
  if (orderCost != null && price <= orderCost * 1.005) {
    return { cls: "good", label: "Great buy", note: "This is at or below the best buy order price. You could sell to orders and make a quick profit." };
  }
  if (auction != null && price < auction * 0.9) {
    return { cls: "good", label: "Good deal", note: "Well below the current auction price. Check that the item has the right enchantments." };
  }
  if (auction != null && price <= auction * 1.05) {
    return { cls: "fair", label: "Fair price", note: "Close to the current auction price. There is little room to flip it for profit." };
  }
  if (auction != null) {
    return { cls: "bad", label: "Overpriced", note: "Above the current auction price. You can probably buy it cheaper in the auction house." };
  }
  return null;
}

function renderDeal(items, price) {
  const box = $("#deal-results");
  if (!items.length) {
    box.innerHTML = `<div class="result"><p class="note">No items found. Try fewer words or check the spelling.</p></div>`;
    return;
  }
  box.innerHTML = items.map((raw) => {
    const item = normalize(raw);
    const verdict = verdictFor(item, price);
    const sellGet = item.price != null ? item.price / (1 + TAX) : null;
    const buyPay = item.order != null ? item.order * (1 + TAX) : null;
    const spread = spreadPercent(item.price, item.order);
    const notes = [];
    if (item.price != null) notes.push(`If you sell at the auction price, you get about ${compact(sellGet)} coins after the 2% tax.`);
    if (item.order != null) notes.push(`To buy from the best order, you pay about ${compact(buyPay)} coins with tax. Whoever sells to that order gets ${compact(item.order)}.`);
    if (item.price == null) notes.push("No auction listing right now. The auction price may be unreliable.");
    if (raw.listings != null && raw.listings > 0 && raw.listings < 3) notes.push("Fewer than 3 listings: the price is only what one or two sellers ask.");
    return `
      <div class="result">
        <div class="result-top">
          <div class="item-name">${itemLink(item)}</div>
          ${verdict ? `<span class="verdict ${verdict.cls}">${esc(verdict.label)}${price != null ? " at " + esc(compact(price)) : ""}</span>` : ""}
        </div>
        <div class="result-grid">
          <div><div class="k">Auction price</div><div class="v">${money(item.price)}</div></div>
          <div><div class="k">Best order</div><div class="v">${money(item.order)}</div></div>
          <div><div class="k">Spread</div><div class="v ${spread == null ? "" : changeClass(spread)}">${spread == null ? "—" : signed(spread, "%")}</div></div>
          <div><div class="k">24h change</div><div class="v ${changeClass(item.change)}">${item.change == null ? "—" : signed(item.change) + "%"}</div></div>
          <div><div class="k">Sold / day</div><div class="v">${item.sales != null ? Number(item.sales).toLocaleString("en-US", { maximumFractionDigits: 1 }) : "—"}</div></div>
        </div>
        ${verdict ? `<p class="note">${esc(verdict.note)}</p>` : ""}
        ${notes.map((n) => `<p class="note">${esc(n)}</p>`).join("")}
      </div>`;
  }).join("");
}

async function runDeal(ev) {
  ev.preventDefault();
  const query = $("#deal-query").value.trim();
  const priceText = $("#deal-price").value.trim();
  const box = $("#deal-results");
  if (!query) return;
  const price = priceText ? parsePrice(priceText) : null;
  if (priceText && price == null) {
    box.innerHTML = `<div class="result"><p class="note">I could not read that price. Use a number like 150000000, 150m or 1.5b.</p></div>`;
    return;
  }
  box.innerHTML = `<div class="result"><p class="note">Searching…</p></div>`;
  try {
    const res = await callTool("search_items", { query, limit: 8 });
    renderDeal(res.items || [], price);
  } catch {
    box.innerHTML = `<div class="result"><p class="note">Live search failed. Check your internet connection and try again.</p></div>`;
  }
}

function setupTabs() {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => {
        const active = t === tab;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", String(active));
      });
      document.querySelectorAll(".panel").forEach((panel) => {
        panel.hidden = panel.id !== `tab-${tab.dataset.tab}`;
      });
      if (tab.dataset.tab === "market" && state.live && state.marketLoadedSort !== state.marketSort) {
        loadMarket();
      }
    });
  });
}

function setupEvents() {
  $("#refresh").addEventListener("click", loadAll);
  $("#market-sort").addEventListener("change", loadMarket);
  $("#market-filter").addEventListener("input", renderMarket);
  $("#deal-form").addEventListener("submit", runDeal);
  $("#watch-refresh").addEventListener("click", refreshWatch);

  document.addEventListener("click", (ev) => {
    const saveBtn = ev.target.closest("[data-save-id]");
    if (saveBtn) {
      const id = saveBtn.dataset.saveId;
      if (state.watch.some((w) => w.id === id)) {
        unwatchItem(id);
      } else {
        const item = findWatchable(id);
        if (item) watchItem(item);
      }
      return;
    }
    const removeBtn = ev.target.closest("[data-remove-id]");
    if (removeBtn) unwatchItem(removeBtn.dataset.removeId);
  });
}

setupTabs();
setupEvents();
renderWatch();
loadAll();
