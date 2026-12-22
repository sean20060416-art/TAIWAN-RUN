import fs from "node:fs/promises";
import path from "node:path";

const DATA_PATH = path.join(process.cwd(), "data", "races.json");

// 縣市與地區對照表
const CITY_REGION_MAP = [
  { region: "北部", cities: ["台北", "臺北", "新北", "基隆", "桃園", "新竹", "宜蘭"] },
  { region: "中部", cities: ["苗栗", "台中", "臺中", "彰化", "南投", "雲林"] },
  { region: "南部", cities: ["嘉義", "台南", "臺南", "高雄", "屏東"] },
  { region: "東部", cities: ["花蓮", "台東", "臺東"] },
  { region: "離島", cities: ["澎湖", "金門", "馬祖", "連江", "綠島", "蘭嶼", "小琉球"] }
];

function detectLocation(text) {
  for (const group of CITY_REGION_MAP) {
    for (const c of group.cities) {
      if (text.includes(c)) {
        return { region: group.region, city: `${c.replace("臺", "台")}市/縣` };
      }
    }
  }
  return { region: "北部", city: "" };
}

function normalizeDate(str) {
  if (!str) return "";
  const m = str.match(/(\d{4})[\/\-\.年](\d{1,2})[\/\-\.月](\d{1,2})/);
  if (!m) return "";
  const iso = `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
  const dt = new Date(`${iso}T00:00:00`);
  return Number.isNaN(dt.getTime()) ? "" : iso;
}

// 智慧日期萃取：支援無標籤卡片、區間日期與雙日期自動排序
function extractDatesSmart(snippet) {
  const clean = snippet.replace(/\s+/g, " ");
  let raceDate = "";
  let regDeadline = "";

  // 1. 有明確標籤時優先採用
  const explicitRace = clean.match(
    /(?:比賽日期|開賽日期|活動日期|競賽日期|起跑日|賽事日期|舉辦日期)[：:\s]*(\d{4}[\/\-\.年]\d{1,2}[\/\-\.月]\d{1,2})/
  );
  if (explicitRace) raceDate = normalizeDate(explicitRace[1]);

  const explicitReg = clean.match(
    /(?:報名截止|截止日期|繳費截止|受理至)[：:\s]*(\d{4}[\/\-\.年]\d{1,2}[\/\-\.月]\d{1,2})/
  );
  if (explicitReg) {
    regDeadline = normalizeDate(explicitReg[1]);
  } else {
    const regRange = clean.match(
      /(?:報名時間|報名期間|受理期間)[：:\s]*\d{4}[\/\-\.年]\d{1,2}[\/\-\.月]\d{1,2}\s*(?:~|～|-|至|到)\s*(\d{4}[\/\-\.年]\d{1,2}[\/\-\.月]\d{1,2})/
    );
    if (regRange) regDeadline = normalizeDate(regRange[1]);
  }

  // 2. 若卡片沒寫「比賽日期」標籤，收集卡片內所有出現的 YYYY/MM/DD 日期
  if (!raceDate) {
    const allMatches = [...clean.matchAll(/(\d{4}[\/\-\.年]\d{1,2}[\/\-\.月]\d{1,2})/g)];
    const validDates = [];

    for (const m of allMatches) {
      const iso = normalizeDate(m[1]);
      if (!iso) continue;
      // 檢查該日期前 10 個字是否為「報名起日」
      const prefix = clean.slice(Math.max(0, m.index - 12), m.index);
      if (/報名(?:開始|時間|期間|起)/.test(prefix)) continue;
      if (!validDates.includes(iso)) validDates.push(iso);
    }

    validDates.sort();
    if (validDates.length === 1) {
      // 只有一個獨立日期，且不是「報名截止：」後面那個，就當成開賽日
      if (validDates[0] !== regDeadline) {
        raceDate = validDates[0];
      }
    } else if (validDates.length >= 2) {
      // 有兩個以上日期時，通常較晚的是開賽日、較早的是報名截止日
      raceDate = validDates[validDates.length - 1];
      if (!regDeadline) regDeadline = validDates[0];
    }
  }

  // 防呆：截止日不可晚於比賽日
  if (raceDate && regDeadline && regDeadline > raceDate) {
    regDeadline = "";
  }

  return { date: raceDate, regDeadline };
}

function detectDistances(text) {
  const dists = [];
  if (/全馬|42\.195|42K/i.test(text)) dists.push("全馬");
  if (/半馬|21\.0975|21K/i.test(text)) dists.push("半馬");
  if (/10K|10公里/i.test(text)) dists.push("10K");
  return dists.length > 0 ? dists : ["全馬", "半馬"];
}

function isValidRaceName(name) {
  if (!name || name.length < 4 || name.length > 45) return false;
  const blacklist = ["訓練營", "線上跑", "接駁車", "成績查詢", "活動回顧", "講座", "體驗營", "志工招募", "住宿"];
  return !blacklist.some((kw) => name.includes(kw));
}

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchPlatform(url, platformName) {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        "Accept-Language": "zh-TW,zh;q=0.9"
      },
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const text = stripHtml(html);

    const results = [];
    // 放寬賽事名稱關鍵字（涵蓋馬拉松、半馬、路跑、越野、挑戰賽、環湖賽）
    const pattern = /([^\s<>]{2,34}(?:馬拉松|半程馬拉松|半馬|路跑賽?|越野賽|挑戰賽|環湖賽)[^\s<>]{0,10})/g;
    let match;
    const todayIso = new Date().toISOString().slice(0, 10);

    while ((match = pattern.exec(text)) !== null) {
      const name = match[1].replace(/^[【\[\(（]|[】\]\)）]$/g, "").trim();
      if (!isValidRaceName(name)) continue;

      const start = Math.max(0, match.index - 60);
      const end = Math.min(text.length, match.index + name.length + 180);
      const snippet = text.slice(start, end);

      const { date, regDeadline } = extractDatesSmart(snippet);
      if (!date || date < todayIso) continue;

      const { region, city } = detectLocation(`${name} ${snippet}`);
      const distances = detectDistances(snippet);
      const isClosed = /額滿|已截止|報名結束/.test(snippet);

      results.push({
        id: `${platformName}-${date}-${name.replace(/[^\w\u4e00-\u9fff]/g, "").slice(0, 18)}`,
        name,
        date,
        regDeadline,
        region,
        city,
        distances,
        status: isClosed ? "closed" : "open",
        statusText: isClosed ? "已額滿/截止" : "開放報名/查詢中",
        platform: platformName,
        url,
        elevation: "",
        tags: []
      });
    }
    console.log(`[${platformName}] 成功解析 ${results.length} 場未來賽事`);
    return results;
  } catch (err) {
    console.warn(`[${platformName}] 抓取失敗 (${url})：${err.message}`);
    return [];
  }
}

async function main() {
  let existing = { updatedAt: "", count: 0, races: [] };
  try {
    const raw = await fs.readFile(DATA_PATH, "utf-8");
    existing = JSON.parse(raw);
  } catch {
    console.log("建立新的 races.json");
  }

  const existingList = Array.isArray(existing.races) ? existing.races : [];
  const mapById = new Map();
  const existingNames = new Set();

  for (const r of existingList) {
    mapById.set(r.id, r);
    existingNames.add(r.name.replace(/\s+/g, ""));
  }

  // 擴充為各大平台「完整賽程列表頁」
  const sources = [
    { url: "https://irunner.biji.co/track", name: "運動筆記" },
    { url: "https://irunner.biji.co/", name: "運動筆記" },
    { url: "https://www.sportsnet.org.tw/schedule.php?schedule_year=2027", name: "中華民國路跑協會" },
    { url: "https://www.sportsnet.org.tw/schedule.php", name: "中華民國路跑協會" },
    { url: "https://bao-ming.com/eb/index", name: "伊貝特報名網" },
    { url: "https://lohasnet.tw/", name: "樂活報名網" },
    { url: "https://www.ctrun.com.tw/Activity", name: "全統運動報名網" },
    { url: "https://www.ibodygo.com.tw/", name: "筆記報名/iBodyGo" }
  ];

  let added = 0;
  for (const src of sources) {
    const fetched = await fetchPlatform(src.url, src.name);
    for (const item of fetched) {
      const normName = item.name.replace(/\s+/g, "");
      if (existingNames.has(normName)) continue;

      existingNames.add(normName);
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
