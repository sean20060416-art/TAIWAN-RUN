import fs from "node:fs/promises";
import path from "node:path";

const OUTPUT_PATH = path.resolve("data/races.json");
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

function inferRegion(text = "") {
  if (/台北|臺北|新北|基隆|桃園|新竹|宜蘭/.test(text)) return "北部";
  if (/苗栗|台中|臺中|彰化|南投|雲林/.test(text)) return "中部";
  if (/嘉義|台南|臺南|高雄|屏東/.test(text)) return "南部";
  if (/花蓮|台東|臺東/.test(text)) return "東部";
  if (/金門|澎湖|馬祖|連江|綠島|蘭嶼/.test(text)) return "離島";
  return "北部";
}

function inferCity(text = "") {
  const m = text.match(
    /(台北市|臺北市|新北市|基隆市|桃園市|新竹市|新竹縣|苗栗縣|台中市|臺中市|彰化縣|南投縣|雲林縣|嘉義市|嘉義縣|台南市|臺南市|高雄市|屏東縣|宜蘭縣|花蓮縣|台東縣|臺東縣|澎湖縣|金門縣|連江縣)/
  );
  return m ? m[1].replace("臺", "台") : "";
}

function inferDistances(text = "") {
  const dists = [];
  if (/全馬|42K|42\.195|超馬|63K|100K/i.test(text)) dists.push("全馬");
  if (/半馬|21K|21\.0975/i.test(text)) dists.push("半馬");
  if (/10K|10\.5K|10公里|11K|12K|路跑/i.test(text)) dists.push("10K");
  return dists.length ? dists : ["半馬", "10K"];
}

function normalizeDate(raw = "") {
  const cleaned = String(raw).trim().replace(/\//g, "-").replace(/年|月/g, "-").replace(/日/g, "");
  const m = cleaned.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "";
}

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

function makeId(name, date) {
  const slug = name
    .toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug}-${date}`.slice(0, 64);
}

async function fetchHtml(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8" },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// 通用連結擷取器（給各大報名網共用）
function extractRacesFromHtml(html, { platform, baseUrl, hrefRegex }) {
  const results = [];
  let match;
  while ((match = hrefRegex.exec(html)) !== null) {
    const rawHref = match[1];
    const href = rawHref.startsWith("http")
      ? rawHref
      : rawHref.startsWith("/")
        ? `${baseUrl}${rawHref}`
        : `${baseUrl}/${rawHref}`;
    const text = stripHtml(match[2]);
    if (!/馬拉松|路跑|半馬|越野|超馬|挑戰賽|Run|Marathon/i.test(text) || text.length < 4 || text.length > 65) continue;

    const context = stripHtml(html.slice(Math.max(0, match.index - 220), match.index + 420));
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
      platform,
      url: href,
      elevation: "",
      tags: /越野|山|嶺/.test(text) ? ["山路挑戰"] : inferDistances(text).includes("全馬") ? ["PB平坦賽道"] : ["風景跑旅"]
    });
  }
  return results;
}

// 來源 1：運動筆記賽事列表（running.biji.co）
async function fetchRunningBiji() {
  try {
    const html = await fetchHtml("https://running.biji.co/?q=competition");
    const list = extractRacesFromHtml(html, {
      platform: "運動筆記",
      baseUrl: "https://running.biji.co",
      hrefRegex: /<a[^>]+href=["']([^"']*(?:competition|irunner\.biji\.co)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi
    });
    console.log(`[運動筆記] 抓到 ${list.length} 筆`);
    return list;
  } catch (err) {
    console.warn("[運動筆記] 抓取失敗，略過：", err.message);
    return [];
  }
}

// 來源 2：樂活報名網（lohasnet.tw）
async function fetchLohas() {
  try {
    const html = await fetchHtml("https://lohasnet.tw/");
    const list = extractRacesFromHtml(html, {
      platform: "樂活報名網",
      baseUrl: "https://lohasnet.tw",
      hrefRegex: /<a[^>]+href=["'](https?:\/\/(?:signup\.)?lohasnet\.tw\/[^"']+|\/[A-Za-z0-9_-]+\/?)["'][^>]*>([\s\S]*?)<\/a>/gi
    });
    console.log(`[樂活報名網] 抓到 ${list.length} 筆`);
    return list;
  } catch (err) {
    console.warn("[樂活報名網] 抓取失敗，略過：", err.message);
    return [];
  }
}

// 來源 3：伊貝特報名網（bao-ming.com）
async function fetchBaoMing() {
  try {
    const html = await fetchHtml("https://bao-ming.com/eb/index");
    const list = extractRacesFromHtml(html, {
      platform: "伊貝特報名網",
      baseUrl: "https://bao-ming.com",
      hrefRegex: /<a[^>]+href=["']([^"']*\/eb\/content\/\d+[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi
    });
    console.log(`[伊貝特報名網] 抓到 ${list.length} 筆`);
    return list;
  } catch (err) {
    console.warn("[伊貝特報名網] 抓取失敗，略過：", err.message);
    return [];
  }
}

// 來源 4：中華民國路跑協會（sportsnet.org.tw）
async function fetchSportsNet() {
  try {
    const html = await fetchHtml("https://www.sportsnet.org.tw/online_reg.php");
    const list = extractRacesFromHtml(html, {
      platform: "中華民國路跑協會",
      baseUrl: "https://www.sportsnet.org.tw",
      hrefRegex: /<a[^>]+href=["']([^"']*(?:reg|event|race)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi
    });
    console.log(`[中華民國路跑協會] 抓到 ${list.length} 筆`);
    return list;
  } catch (err) {
    console.warn("[中華民國路跑協會] 抓取失敗，略過：", err.message);
    return [];
  }
}

// 來源 5：跑者廣場全國賽會（taipeimarathon.org.tw）
async function fetchTaipeiMarathon() {
  try {
    const html = await fetchHtml("http://www.taipeimarathon.org.tw/contest.aspx");
    const list = extractRacesFromHtml(html, {
      platform: "跑者廣場",
      baseUrl: "http://www.taipeimarathon.org.tw",
      hrefRegex: /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
    });
    console.log(`[跑者廣場] 抓到 ${list.length} 筆`);
    return list;
  } catch (err) {
    console.warn("[跑者廣場] 抓取失敗，略過：", err.message);
    return [];
  }
}

async function readExisting() {
  try {
    const raw = JSON.parse(await fs.readFile(OUTPUT_PATH, "utf8"));
    return Array.isArray(raw) ? raw : (raw.races || []);
  } catch {
    return [];
  }
}

function mergeRaces(existing, fetched) {
  const map = new Map();
  const today = new Date();
  today.setDate(today.getDate() - 7);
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

const [existing, biji, lohas, baoming, sportsnet, runnerPlaza] = await Promise.all([
  readExisting(),
  fetchRunningBiji(),
  fetchLohas(),
  fetchBaoMing(),
  fetchSportsNet(),
  fetchTaipeiMarathon()
]);

const races = mergeRaces(existing, [...biji, ...lohas, ...baoming, ...sportsnet, ...runnerPlaza]);
const payload = {
  updatedAt: new Date().toISOString(),
  count: races.length,
  races
};

await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
await fs.writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
console.log(`完成！共整理 ${races.length} 筆賽事，已寫入 ${OUTPUT_PATH}`);
