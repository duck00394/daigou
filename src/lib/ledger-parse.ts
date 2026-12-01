// 採購帳：照記事本的寫法一行一個代購，拆成「代購、角色（數量、單價、❌／✅）、已轉、運費、二補、總額」
// 例：「讀品交易所 醫生兔兔*2 ❌小甲蟲 20賣貨便 已轉1900」
// 只拆字，不查資料庫；角色要對到哪個商品由伺服器那邊決定（簡寫、「醫生 兔兔」分開打都在那邊處理）

export type Mark = "koca" | "myship" | "sold" | null;
export type ItemToken = { text: string; qty: number; price: number | null; mark: Mark };
export type LedgerLine = {
  raw: string;
  agent: string;
  items: ItemToken[];
  paid: number[]; // 已轉（可以好幾筆）
  ship: number; // 賣貨便等運費
  extra2: number | null; // 二補金額
  need2: boolean; // 只寫「需二補」沒寫金額
  total: number | null; // 代購報的總額
  skipped: string[]; // 看不懂的字
};

const half = (s: string) =>
  s
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[＊✕✖×xX]/g, (c, i, all) => (/\d/.test(all[i + 1] ?? "") ? "*" : c))
    .replace(/＊/g, "*")
    .replace(/，/g, ",")
    .replace(/\uFE0F/g, "");

const num = (s: string) => Number(s.replace(/,/g, ""));

/** 記帳寫法（可以在設定改）：符號、說法 */
export type LedgerRules = { koca: string[]; myship: string[]; sold: string[]; paid: string[]; ship: string[]; cut: string[]; refund: string[] };
export const DEFAULT_RULES: LedgerRules = {
  koca: ["❌", "✗", "✘"],
  // ⭕＝賣貨便上架（「20賣貨便」是運費，所以上架用符號）
  myship: ["⭕", "○", "◯"],
  sold: ["✅", "✔", "✓", "☑"],
  paid: ["已轉", "已付", "已匯"],
  ship: ["賣貨便", "運費"],
  cut: ["沒買到", "沒有買到", "沒搶到", "被砍單", "被砍", "砍單", "砍掉"],
  refund: ["已退款", "以退款", "已退", "退款", "退回", "退了", "退"],
};
const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 好幾個說法 → 一個比對式（長的先比，「已退款」先於「退」） */
export const alt = (xs: string[]) => [...new Set(xs.filter(Boolean))].sort((a, b) => b.length - a.length).map(esc).join("|") || "(?!)";

type Compiled = { KOCA: RegExp; SOLD: RegExp; MYSHIP: RegExp; SYM: string; PAID: RegExp; SHIP1: RegExp; SHIP2: RegExp; SKIP: RegExp; AMT: RegExp };
const cache = new Map<string, Compiled>();
function compile(r: LedgerRules): Compiled {
  const key = JSON.stringify(r);
  const hit = cache.get(key);
  if (hit) return hit;
  const sym = alt([...r.koca, ...r.sold, ...r.myship]);
  const paid = alt(r.paid);
  const ship = alt(r.ship);
  const c: Compiled = {
    KOCA: new RegExp(alt(r.koca), "g"),
    SOLD: new RegExp(alt(r.sold), "g"),
    MYSHIP: new RegExp(alt(r.myship), "g"),
    SYM: sym,
    PAID: new RegExp(`^(?:${paid})\\s*([\\d,]+)元?$`),
    SHIP1: new RegExp(`^([\\d,]+)元?(?:${ship})$`),
    SHIP2: new RegExp(`^(?:${ship})([\\d,]+)元?$`),
    SKIP: new RegExp(`轉帳|上架商品|${paid}`),
    AMT: new RegExp(`^((?:${paid})[\\d,]+元?|[\\d,]+元?(?:${ship})|(?:${ship})[\\d,]+元?|(需)?二補([\\d,]+元?)?|(總額|總共|共)[\\d,]+元?)$`),
  };
  cache.set(key, c);
  return c;
}

/** 一行字 → 一個代購；沒有代購名字或什麼都沒有就回傳 null */
export function parseLine(raw0: string, rules: LedgerRules = DEFAULT_RULES): LedgerLine | null {
  const raw = raw0.trim();
  if (!raw) return null;
  const { KOCA, SOLD, MYSHIP, SYM, PAID, SHIP1, SHIP2, SKIP } = compile(rules);
  // 「❌ 護士獅薩」「護士獅薩 ❌」：符號和角色中間有空白的，黏到旁邊的角色上
  const text = half(raw)
    .replace(new RegExp(`(^|\\s)((?:${SYM})+)\\s+(?!\\s|${SYM})`, "g"), "$1$2")
    .replace(new RegExp(`(\\S)\\s+((?:${SYM})+)(?=\\s|$)`, "g"), "$1$2");
  const tokens = text
    // 「醫生兔兔 750*2」「吉伊*3 每隻都580」：價錢跟前面的角色黏起來
    .replace(/\s+(?=(?:每(?:隻|個)都?|一(?:隻|個)|@)\s*\d)/g, "")
    .replace(/(\D)\s+(\d{2,6}\*\d+)(?=[\s、,+＋]|$)/g, "$1$2")
    .split(/[\s、,+＋]+/)
    .filter(Boolean);
  if (!tokens.length) return null;
  const line: LedgerLine = { raw, agent: "", items: [], paid: [], ship: 0, extra2: null, need2: false, total: null, skipped: [] };
  let first = true;
  for (const tk of tokens) {
    let m: RegExpExecArray | null;
    if ((m = PAID.exec(tk))) {
      line.paid.push(num(m[1]));
      continue;
    }
    if ((m = SHIP1.exec(tk)) || (m = SHIP2.exec(tk))) {
      line.ship += num(m[1]);
      continue;
    }
    if ((m = /^(?:需)?二補([\d,]+)元?$/.exec(tk))) {
      line.extra2 = (line.extra2 ?? 0) + num(m[1]);
      continue;
    }
    if (/^需二補$/.test(tk)) {
      line.need2 = true;
      continue;
    }
    if ((m = /^(?:總額|總共|共)([\d,]+)元?$/.exec(tk))) {
      line.total = num(m[1]);
      continue;
    }
    if (first) {
      line.agent = tk.replace(KOCA, "").replace(SOLD, "").replace(MYSHIP, "");
      first = false;
      continue;
    }
    const mark: Mark = SOLD.test(tk) ? "sold" : KOCA.test(tk) ? "koca" : MYSHIP.test(tk) ? "myship" : null;
    KOCA.lastIndex = 0;
    SOLD.lastIndex = 0;
    MYSHIP.lastIndex = 0;
    let t = tk.replace(KOCA, "").replace(SOLD, "").replace(MYSHIP, "");
    if (!t) continue;
    let qty = 1;
    let each: number | null = null;
    // 「吉伊*3每隻都580」「吉伊每隻580」「吉伊@580」：每隻的價錢
    if ((m = /^(.+?)(?:每(?:隻|個)都?|一(?:隻|個)|@)(\d+)元?$/.exec(t))) {
      t = m[1];
      each = Number(m[2]);
    }
    if ((m = /^(.+?)\*(\d+)$/.exec(t))) {
      t = m[1];
      qty = Number(m[2]);
    }
    let price: number | null = null;
    // 角色後面直接接 2～6 位數字＝這家的單價（例：小甲蟲458）；開頭是數字的（2024聖誕）不算
    if ((m = /^(.*\D)(\d{2,6})$/.exec(t)) && !/^\d/.test(m[1])) {
      t = m[1];
      price = Number(m[2]);
    }
    if ((m = /^(.+?)\*(\d+)$/.exec(t))) {
      t = m[1];
      qty = Number(m[2]);
    }
    if (/^\d+$/.test(t) || SKIP.test(t)) {
      line.skipped.push(tk);
      continue;
    }
    line.items.push({ text: t, qty: Math.max(1, qty), price: each ?? price, mark });
  }
  if (!line.agent) return null;
  return line;
}

/**
 * 整段（LINE 傳來的、或頁面上一次貼好幾行）：
 * - 第一行只有一個詞、沒有金額 → 當成系列名稱（LINE 用；頁面上系列另外選）
 * - 「❌為Koca已上架商品」這種說明、只有名字沒有角色也沒有金額的行會略過
 */
export function parseLedger(text: string, opts: { seriesFirst?: boolean; rules?: LedgerRules } = {}) {
  const rules = opts.rules ?? DEFAULT_RULES;
  const rows = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  let series: string | null = null;
  if (opts.seriesFirst && rows.length && !/\d/.test(rows[0]) && !/\s/.test(rows[0].replace(/\s*系列$/, "系列"))) series = rows.shift()!;
  const lines: LedgerLine[] = [];
  const ignored: string[] = [];
  // 只有金額的行（「20賣貨便」「已轉2056」）是上一個代購的，接到上一行
  const { AMT } = compile(rules);
  for (const r of rows) {
    const toks = half(r).split(/[\s、,]+/).filter(Boolean);
    if (lines.length && toks.length && toks.every((x) => AMT.test(x))) {
      const prev = lines[lines.length - 1];
      const extra = parseLine(`_ ${r}`, rules)!;
      prev.raw += ` ${r}`;
      prev.paid.push(...extra.paid);
      prev.ship += extra.ship;
      if (extra.extra2 != null) prev.extra2 = (prev.extra2 ?? 0) + extra.extra2;
      prev.need2 ||= extra.need2;
      if (extra.total != null) prev.total = extra.total;
      continue;
    }
    const l = parseLine(r, rules);
    if (!l || (!l.items.length && !l.paid.length && l.total == null && !l.ship && l.extra2 == null)) {
      ignored.push(r);
      continue;
    }
    lines.push(l);
  }
  return { series, lines, ignored };
}
