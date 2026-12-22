import fs from "node:fs/promises";
import path from "node:path";

const DATA_PATH = path.join(process.cwd(), "data", "races.json");
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

// 1. 清理現有清單裡的明顯重複與髒標題（例如「主題路跑」、新聞長標題）
function cleanTitle(raw) {
  if (!raw) return "";
  let t = raw
    .replace(/^[，,。、\s]+/, "")
    .replace(/將於\d{4}年\d{1,2}月.*$/, "")
    .trim();
  // 如果有書名號《...》，優先抽出書名號裡的正式賽事名稱
  const bookMatch = t.match(/《([^》]{4,30})》/);
  if (bookMatch && /(?:馬拉松|路跑|半馬|越野|挑戰賽)/.test(bookMatch[1])) {
    t = bookMatch[1].trim();
  }
  return t;
}

function isNoiseTitle(name) {
  const exactBlock = ["主題路跑", "路跑賽", "馬拉松", "半程馬拉松", "公益路跑", "城市路跑"];
  if (exactBlock.includes(name)) return true;
  if (name.length < 4 || name.length > 32) return true;
  const badWords = ["訓練營", "線上跑", "接駁車", "成績查詢", "活動回顧", "講座", "體驗營", "超萌物資"];
  return badWords.some((w) => name.includes(w));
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

// 2. 使用 Gemini AI 結構化擷取乾淨賽事資料
async function extractWithAI(pageText, platformName, sourceUrl) {
  if (!GEMINI_API_KEY) return null;

  const todayIso = new Date().toISOString().slice(0, 10);
  const prompt = `
你是台灣路跑賽事資料整理專家。請從以下「${platformName}」網頁文字中，萃取出所有「舉辦日期在 ${todayIso} 之後」的實體路跑／馬拉松賽事。

嚴格規則：
1. name（賽事正式名稱）：必須是乾淨、完整的官方活動名稱（例如「2027 ZEPRO RUN 全國半程馬拉松－桃園場」或「漫步彩虹雲端路跑」）。絕對禁止包含新聞行銷副標（如「夢幻登場」「超萌物資」「將於2027年4月」），也禁止太籠統的詞（如「主題路跑」），不要切掉英文品牌前綴。
2. date（比賽開賽日）：格式 YYYY-MM-DD。必須是實際起跑日，絕對不能把「報名截止日」或「報名開始日」填進 date。不確定開賽日就捨棄該筆。
3. regDeadline（報名截止日）：格式 YYYY-MM-DD，若文中沒寫清楚或晚於 date 就填 ""。
4. city：寫精準縣市（例如「台北市」「新北市」「桃園市」「台中市」「宜蘭縣」），不要寫「市/縣」。
5. region：只能填「北部」「中部」「南部」「東部」「離島」其中之一。
6. distances：從「全馬」「半馬」「10K」中選出該賽事有包含的組別陣列。
7. 同一場比賽只保留一筆，不要重複輸出。

網頁內容：
${pageText.slice(0, 24000)}
`;

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  name: { type: "STRING" },
                  date: { type: "STRING" },
                  regDeadline: { type: "STRING" },
                  region: { type: "STRING" },
                  city: { type: "STRING" },
                  distances: { type: "ARRAY", items: { type: "STRING" } },
                  status: { type: "STRING" }
                },
                required: ["name", "date", "regDeadline", "region", "city", "distances", "status"]
              }
            }
          }
        }),
        signal: AbortSignal.timeout(30000)
      }
    );

    if (!res.ok) {
      console.warn(`[AI-${platformName}] API 回應錯誤 HTTP ${res.status}`);
      return null;
    }

    const data = await res.json();
    const jsonText = data.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
    const items = JSON.parse(jsonText);

    return items
      .map((it) => {
        const name = cleanTitle(it.name);
        if (isNoiseTitle(name)) return null;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(it.date) || it.date < todayIso) return null;

        let regDeadline = /^\d{4}-\d{2}-\d{2}$/.test(it.regDeadline) ? it.regDeadline : "";
        if (regDeadline && regDeadline > it.date) regDeadline = "";

        const validRegions = ["北部", "中部", "南部", "東部", "離島"];
        const region = validRegions.includes(it.region) ? it.region : "北部";
        const isClosed = it.status === "closed";

        return {
          id: `${platformName}-${it.date}-${name.replace(/[^\w\u4e00-\u9fff]/g, "").slice(0, 18)}`,
          name,
          date: it.date,
          regDeadline,
          region,
          city: (it.city || "").replace("臺", "台"),
          distances: Array.isArray(it.distances) && it.distances.length ? it.distances : ["全馬", "半馬"],
          status: isClosed ? "closed" : "open",
          statusText: isClosed ? "已額滿/截止" : "熱烈報名中",
          platform: platformName,
          url: sourceUrl,
          elevation: "",
          tags: []
        };
      })
      .filter(Boolean);
  } catch (err) {
    console.warn(`[AI-${platformName}] 解析失敗：${err.message}`);
    return null;
  }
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

    if (GEMINI_API_KEY) {
      const aiResults = await extractWithAI(text, platformName, url);
      if (aiResults) {
        console.log(`[AI-${platformName}] 精準萃取 ${aiResults.length} 場賽事`);
        return aiResults;
      }
    }

    console.log(`[${platformName}] 未設定 GEMINI_API_KEY 或 AI 略過，保留現有資料`);
    return [];
  } catch (err) {
    console.warn(`[${platformName}] 抓取失敗：${err.message}`);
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
  const mapByKey = new Map();

  // 先清洗現有清單裡的舊髒資料（不影響 locked: true 的手動確認賽事）
  for (const r of existingList) {
    if (r.locked) {
      mapByKey.set(`${r.date}-${r.name.replace(/\s+/g, "")}`, r);
      continue;
    }
    const cleanedName = cleanTitle(r.name);
    if (isNoiseTitle(cleanedName)) continue;

    const fixed = {
      ...r,
      name: cleanedName,
      city: (r.city || "").replace("/縣", "")
    };
    const key = `${fixed.date}-${cleanedName.replace(/\s+/g, "")}`;
    if (!mapByKey.has(key)) {
      mapByKey.set(key, fixed);
    }
  }

  const sources = [
    { url: "https://irunner.biji.co/track", name: "運動筆記" },
    { url: "https://www.sportsnet.org.tw/schedule.php?schedule_year=2027", name: "中華民國路跑協會" },
    { url: "https://bao-ming.com/eb/index", name: "伊貝特報名網" },
    { url: "https://lohasnet.tw/", name: "樂活報名網" },
    { url: "https://www.ctrun.com.tw/Activity", name: "全統運動報名網" }
  ];

  let added = 0;
  for (const src of sources) {
    const fetched = await fetchPlatform(src.url, src.name);
    for (const item of fetched) {
      const key = `${item.date}-${item.name.replace(/\s+/g, "")}`;
      if (mapByKey.has(key)) continue;
      mapByKey.set(key, item);
      added++;
    }
  }

  const mergedRaces = Array.from(mapByKey.values()).sort((a, b) =>
    (a.date || "").localeCompare(b.date || "")
  );

  const output = {
    updatedAt: new Date().toISOString(),
    count: mergedRaces.length,
    races: mergedRaces
  };

  await fs.mkdir(path.dirname(DATA_PATH), { recursive: true });
  await fs.writeFile(DATA_PATH, JSON.stringify(output, null, 2), "utf-8");

  console.log(`✅ AI 清洗與更新完成！新增 ${added} 場，目前總計 ${mergedRaces.length} 場乾淨賽事。`);
}

main();
