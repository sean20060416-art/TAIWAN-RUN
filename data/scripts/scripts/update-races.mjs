import fs from "node:fs/promises";
import path from "node:path";

const OUTPUT_PATH = path.resolve("data/races.json");
// 若你有 Google Sheets 發布的 CSV 網址，填在這裡就會每天自動從試算表同步成 JSON
const SHEET_CSV_URL = "";

function normalizeDate(raw = "") {
  const cleaned = String(raw).trim().replace(/\//g, "-");
  const m = cleaned.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "";
}

function parseCSV(text) {
  const rows = [];
  let row = [], cell = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (ch === '"' && inQuotes && next === '"') { cell += '"'; i++; }
    else if (ch === '"') { inQuotes = !inQuotes; }
    else if (ch === "," && !inQuotes) { row.push(cell.trim()); cell = ""; }
    else if ((ch === "\n" || ch === "\r") && !inQuotes) {
      if (ch === "\r" && next === "\n") i++;
      row.push(cell.trim());
      if (row.some(v => v !== "")) rows.push(row);
      row = []; cell = "";
    } else { cell += ch; }
  }
  if (cell.length || row.length) { row.push(cell.trim()); rows.push(row); }
  if (rows.length < 2) return [];
  const [headers, ...body] = rows;
  return body.map(cols => {
    const obj = Object.fromEntries(headers.map((h, idx) => [h.trim(), (cols[idx] ?? "").trim()]));
    return {
      ...obj,
      distances: obj.distances ? obj.distances.split("|").map(s => s.trim()).filter(Boolean) : [],
      tags: obj.tags ? obj.tags.split("|").map(s => s.trim()).filter(Boolean) : []
    };
  });
}

async function fetchSourceRaces() {
  if (SHEET_CSV_URL) {
    const res = await fetch(`${SHEET_CSV_URL}${SHEET_CSV_URL.includes("?") ? "&" : "?"}_t=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseCSV(await res.text());
  }
  // 還沒填 CSV 時，先讀取既有 races.json 並重新整理更新時間
  const raw = JSON.parse(await fs.readFile(OUTPUT_PATH, "utf8"));
  return Array.isArray(raw) ? raw : (raw.races || []);
}

function dedupeAndSort(races) {
  const map = new Map();
  for (const r of races) {
    const date = normalizeDate(r.date);
    const name = String(r.name || "").trim();
    if (!name || !date) continue;
    const key = `${name.toLowerCase()}__${date}`;
    map.set(key, {
      id: r.id || `${name}-${date}`,
      name,
      date,
      regDeadline: normalizeDate(r.regDeadline),
      region: r.region || "北部",
      city: r.city || "",
      distances: Array.isArray(r.distances) ? r.distances : [],
      status: r.status || "open",
      statusText: r.statusText || "熱烈報名中",
      platform: r.platform || "",
      url: r.url || "",
      elevation: r.elevation || "",
      tags: Array.isArray(r.tags) ? r.tags : []
    });
  }
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

const races = dedupeAndSort(await fetchSourceRaces());
const payload = {
  updatedAt: new Date().toISOString(),
  count: races.length,
  races
};

await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
await fs.writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
console.log(`Updated ${races.length} races at ${payload.updatedAt}`);
