import fs from "node:fs/promises";
import path from "node:path";

const DATA_PATH = path.join(process.cwd(), "data", "races.json");

// 1. 工具函式：標準化日期格式 YYYY-MM-DD
function normalizeDate(str) {
  if (!str) return "";
  const m = str.match(/(\d{4})[\/\-\.年](\d{1,2})[\/\-\.月](\d{1,2})/);
  if (!m) return "";
  const y = m[1];
  const mo = String(m[2]).padStart(2, "0");
  const d = String(m[3]).padStart(2, "0");
  const iso = `${y}-${mo}-${d}`;
  const dt = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return "";
  return iso;
}

// 2. 工具函式：從文字區塊嚴格分離「比賽日期」與「報名截止日」
function extractDatesStrict(text) {
  const clean = text.replace(/\s+/g, " ");
  let raceDate = "";
  let regDeadline = "";

  // 優先抓明確的「比賽日期 / 開賽日期 / 活動日期 / 競賽日期」
  const raceMatch = clean.match(
    /(?:比賽日期|開賽日期|活動日期|競賽日期|起跑日|賽事日期|Race\s*Date)[：:\s]*(\d{4}[\/\-\.年]\d{1,2}[\/\-\.月]\d{1,2})/i
  );
  if (raceMatch) {
    raceDate = normalizeDate(raceMatch[1]);
  }

  // 優先抓明確的「報名截止 / 截止日期 / 繳費截止 / 報名期間（取結束日）」
  const deadlineMatch = clean.match(
    /(?:報名截止|截止日期|繳費截止|受理至|Registration\s*Close)[：:\s]*(\d{4}[\/\-\.年]\d{1,2}[\/\-\.月]\d{1,2})/i
  );
  if (deadlineMatch) {
    regDeadline = normalizeDate(deadlineMatch[1]);
  } else {
    // 處理區間寫法：例如「報名時間：2026/10/01 ~ 2026/11/30」→ 取後方日期當截止日
    const rangeMatch = clean.match(
      /(?:報名時間|報名期間|受理期間)[：:\s]*\d{4}[\/\-\.年]\d{1,2}[\/\-\.月]\d{1,2}\s*(?:~|～|-|至|到)\s*(\d{4}[\/\-\.年]\d{1,2}[\/\-\.月]\d{1,2})/i
    );
    if (rangeMatch) {
      regDeadline = normalizeDate(rangeMatch[1]);
    }
  }

  // 防呆 1：如果沒有抓到明確的比賽日期，寧願留空跳過，不要誤抓「報名日」來充數
  if (!raceDate) {
    return { date: "", regDeadline };
  }

  // 防呆 2：如果「報名截止日」竟然晚於「比賽日期」，代表兩欄可能抓反或誤判，清空截止日避免誤導
  if (regDeadline && regDeadline > raceDate) {
    console.warn(`⚠️ 偵測到異常日期（截止日 ${regDeadline} > 比賽日 ${raceDate}），已自動清空截止日待確認。`);
    regDeadline = "";
  }

  return { date: raceDate, regDeadline };
}

// 3. 判斷是否為有效賽事名稱（排除雜訊）
function isValidRaceName(name) {
  if (!name || name.length < 4) return false;
  const blacklist = ["訓練營", "線上跑", "接駁車", "成績查詢", "活動回顧", "講座", "體驗營"];
  return !blacklist.some((kw) => name.includes(kw));
}

// 4. 簡易 HTML 標籤清除
function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// 5. 抓取單一平台（示範結構，可依各平台實際 DOM 微調）
async function fetchPlatform(url, platformName) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; TW-RUN-Bot/1.0)" },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const text = stripHtml(html);

    const results = [];
    // 尋找含「馬拉松 / 路跑 / 半馬」的片段並做嚴格日期分離
    const pattern = /([^\s]{2,30}(?:馬拉松|路跑賽?|半程馬拉松)[^\s]{0,12})/g;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const name = match[1].trim();
      if (!isValidRaceName(name)) continue;

      // 只看緊鄰該標題前後較小的視窗（避免誤抓鄰居比賽的日期）
      const start = Math.max(0, match.index - 80);
      const end = Math.min(text.length, match.index + name.length + 180);
      const snippet = text.slice(start, end);

      const { date, regDeadline } = extractDatesStrict(snippet);
      if (!date) continue; // 沒抓到明確比賽日就跳過，寧缺勿濫

      // 只收未來尚未舉辦的賽事
      const todayIso = new Date().toISOString().slice(0, 10);
      if (date < todayIso) continue;

      results.push({
        id: `${platformName}-${date}-${name.replace(/[^\w\u4e00-\u9fff]/g, "").slice(0, 18)}`,
        name,
        date,
        regDeadline,
        region: "北部",
        city: "",
        distances: ["全馬", "半馬"],
        status: "open",
        statusText: "待確認簡章",
        platform: platformName,
        url,
        elevation: "",
        tags: []
      });
    }
    return results;
  } catch (err) {
    console.warn(`[${platformName}] 抓取失敗：${err.message}`);
    return [];
  }
}

async function main() {
  // 讀取現有 races.json
  let existing = { updatedAt: "", count: 0, races: [] };
  try {
    const raw = await fs.readFile(DATA_PATH, "utf-8");
    existing = JSON.parse(raw);
  } catch {
    console.log("找不到現有 races.json，將建立新檔案。");
  }

  const existingList = Array.isArray(existing.races) ? existing.races : [];

  // 建立索引（以 id 與標準化名稱為主）
  const mapById = new Map();
  const lockedNames = new Set();

  for (const r of existingList) {
    mapById.set(r.id, r);
    // 只要有標記 locked: true，或原本就是你手動核對好的賽事，就納入保護
    if (r.locked) {
      lockedNames.add(r.name.replace(/\s+/g, ""));
    }
  }

  const sources = [
    { url: "https://irunner.biji.co/", name: "運動筆記" },
    { url: "https://www.sportsnet.org.tw/schedule.php?schedule_year=2027", name: "中華民國路跑協會" },
    { url: "https://bao-ming.com/", name: "伊貝特報名網" },
    { url: "https://lohasnet.tw/", name: "樂活報名網" },
    { url: "https://www.ctrun.com.tw/", name: "全統運動報名網" }
  ];

  let added = 0;
  for (const src of sources) {
    const fetched = await fetchPlatform(src.url, src.name);
    for (const item of fetched) {
      const normName = item.name.replace(/\s+/g, "");

      // 保護機制 1：已鎖定的比賽絕對不覆蓋
      if (lockedNames.has(normName)) {
        continue;
      }

      // 保護機制 2：同一場比賽若已存在且日期已確認，不隨便被覆蓋
      const isDuplicate = existingList.some(
        (ex) => ex.name.replace(/\s+/g, "") === normName
      );
      if (isDuplicate) continue;

      mapById.set(item.id, item);
      added++;
    }
  }

  const mergedRaces = Array.from(mapById.values()).sort((a, b) =>
    (a.date || "").localeCompare(b.date || "")
  );

  const output = {
    updatedAt: new Date().toISOString(),
    count: mergedRaces.length,
    races: mergedRaces
  };

  await fs.mkdir(path.dirname(DATA_PATH), { recursive: true });
  await fs.writeFile(DATA_PATH, JSON.stringify(output, null, 2), "utf-8");

  console.log(`✅ 更新完成！原有 ${existingList.length} 場，新增 ${added} 場，總計 ${mergedRaces.length} 場。`);
}

main();
