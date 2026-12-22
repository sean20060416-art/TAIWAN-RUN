import fs from "node:fs/promises";
import path from "node:path";

const OUTPUT_PATH = path.resolve("data/races.json");
const USER_AGENT =
  "Mozilla/5.0 (compatible; TW-Run-Bot/1.0; +https://github.com/sean20060416-art/TAIWAN-RUN)";

// 縣市自動對應地區
function inferRegion(text = "") {
  if (/台北|臺北|新北|基隆|桃園|新竹|宜蘭/.test(text)) return "北部";
  if (/苗栗|台中|臺中|彰化|南投|雲林/.test(text)) return "中部";
  if (/嘉義|台南|臺南|高雄|屏東/.test(text)) return "南部";
  if (/花蓮|台東|臺東/.test(text)) return "東部";
  if (/金門|澎湖|馬祖|連江|綠島|蘭嶼/.test(text)) return "離島";
  return "北部";
}

// 擷取縣市名稱
function inferCity(text = "") {
  const m = text.match(
    /(台北市|臺北市|新北市|基隆市|桃園市|新竹市|新竹縣|苗栗縣|台中市|臺中市|彰化縣|南投縣|雲林縣|嘉義市|嘉義縣|台南市|臺南市|高雄市|屏東縣|宜蘭縣|花蓮縣|台東縣|臺東縣|澎湖縣|金門縣|連江縣)/
  );
  return m ? m[1].replace("臺", "台") : "";
}

// 從文字推測距離組別
function inferDistances(text = "") {
  const dists = [];
  if (/全馬|42K|42\.195|超馬/i.test(text)) dists.push("全馬");
  if (/半馬|21K|21\.0975/i.test(text)) dists.push("半馬");
  if (/10K|10公里|路跑/i.test(text)) dists.push("10K");
  return dists.length ? dists : ["半馬", "10K"];
}

// 統一日期格式為 YYYY-MM-DD
function normalizeDate(raw = "") {
  const cleaned = String(raw).trim().replace(/\//g, "-").replace(/年|月/g, "-").replace(/日/g, "");
  const m = cleaned.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "";
}

// 移除 HTML 標籤與多餘空白
function stripHtml(html = "") {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// 產生穩定唯一 id
function makeId(name, date) {
  const slug = name
    .toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug}-${date}`.slice(0, 64);
}

// 帶逾時機制的 fetch，避免單一網站卡死整個排程
async function fetchHtml(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// 來源 1：樂活報名網（lohasnet.tw）
async function fetchLohas() {
  try {
    const html = await fetchHtml("https://lohasnet.tw/");
    const results = [];
    // 抓取連結與鄰近文字中的賽事名稱與日期
    const anchorRegex = /<a[^>]+href=["'](https?:\/\/lohasnet\.tw\/[^"']+|\/[A-Za-z0-9_-]+\/?)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = anchorRegex.exec(html)) !== null) {
      const href = match[1].startsWith("http") ? match[1] : `https://lohasnet.tw${match[1]}`;
      const text = stripHtml(match[2]);
      if (!/馬拉松|路跑|半馬|挑戰賽/.test(text) || text.length < 4 || text.length > 60) continue;

      const context = stripHtml(html.slice(Math.max(0, match.index - 200), match.index + 400));
      const dateMatch = context.match(/202[6-8][\/\-年]\d{1,2}[\/\-月]\d{1,2}/);
      const date = dateMatch ? normalizeDate(dateMatch[0]) : "";
      if (!date) continue;

      const isClosed = /已額滿|報名截止|活動結束/.test(context);
      results.push({
        id: makeId(text, date),
        name: text,
        date,
        regDeadline: "",
        region: inferRegion(text + context),
        city: inferCity(text + context),
        distances: inferDistances(text + context),
        status: isClosed ? "closed" : "open",
        statusText: isClosed ? "已額滿/截止" : "熱烈報名中",
        platform: "樂活報名網",
        url: href,
        elevation: "",
        tags: inferDistances(text).includes("全馬") ? ["PB平坦賽道"] : ["風景跑旅"]
      });
    }
    console.log(`[樂活報名網] 抓到 ${results.length} 筆`);
    return results;
  } catch (err) {
    console.warn("[樂活報名網] 抓取失敗，略過：", err.message);
    return [];
  }
}

// 來源 2：伊貝特報名網（bao-ming.com）
async function fetchBaoMing() {
  try {
    const html = await fetchHtml("https://bao-ming.com/eb/index");
    const results = [];
    const anchorRegex = /<a[^>]+href=["']([^"']*\/eb\/content\/\d+[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = anchorRegex.exec(html)) !== null) {
      const href = match[1].startsWith("http") ? match[1] : `https://bao-ming.com${match[1]}`;
      const text = stripHtml(match[2]);
      if (!/馬拉松|路跑|半馬|越野/.test(text) || text.length < 4 || text.length > 60) continue;

      const context = stripHtml(html.slice(Math.max(0, match.index - 200), match.index + 400));
      const dateMatch = context.match(/202[6-8][\/\-年]\d{1,2}[\/\-月]\d{1,2}/);
      const date = dateMatch ? normalizeDate(dateMatch[0]) : "";
      if (!date) continue;

      const isClosed = /已額滿|截止|結束/.test(context);
      const isLottery = /抽籤|登記/.test(context);
      results.push({
        id: makeId(text, date),
        name: text,
        date,
        regDeadline: "",
        region: inferRegion(text + context),
        city: inferCity(text + context),
        distances: inferDistances(text + context),
        status: isClosed ? "closed" : isLottery ? "lottery" : "open",
        statusText: isClosed ? "已額滿/截止" : isLottery ? "需抽籤登記" : "熱烈報名中",
        platform: "伊貝特報名網",
        url: href,
        elevation: "",
        tags: []
      });
    }
    console.log(`[伊貝特報名網] 抓到 ${results.length} 筆`);
    return results;
  } catch (err) {
    console.warn("[伊貝特報名網] 抓取失敗，略過：", err.message);
    return [];
  }
}

// 讀取既有 data/races.json（保留你手動補過的精緻欄位）
async function readExisting() {
  try {
    const raw = JSON.parse(await fs.readFile(OUTPUT_PATH, "utf8"));
    return Array.isArray(raw) ? raw : (raw.races || []);
  } catch {
    return [];
  }
}

// 合併、去重、過濾掉太久以前的舊賽事、依日期排序
function mergeRaces(existing, fetched) {
  const map = new Map();
  const today = new Date();
  today.setDate(today.getDate() - 7); // 保留近 7 天剛結束的賽事，更舊的自動清除
  const cutoff = today.toISOString().slice(0, 10);

  for (const r of [...existing, ...fetched]) {
    const date = normalizeDate(r.date);
    const name = String(r.name || "").trim();
    if (!name || !date || date < cutoff) continue;

    const key = `${name.replace(/\s+/g, "").toLowerCase()}__${date}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...r, date, name });
    } else {
      // 保留既有較完整的欄位，只用新資料更新狀態
      map.set(key, {
        ...prev,
        status: r.status || prev.status,
        statusText: r.statusText || prev.statusText,
        url: prev.url || r.url
      });
    }
  }

  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// 主程式
const [existing, lohas, baoming] = await Promise.all([
  readExisting(),
  fetchLohas(),
  fetchBaoMing()
]);

const races = mergeRaces(existing, [...lohas, ...baoming]);
const payload = {
  updatedAt: new Date().toISOString(),
  count: races.length,
  races
};

await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
await fs.writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
console.log(`完成！共整理 ${races.length} 筆賽事，已寫入 ${OUTPUT_PATH}`);
