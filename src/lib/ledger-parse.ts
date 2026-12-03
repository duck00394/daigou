// 採購帳：照記事本的寫法一行一個代購，拆成「代購、角色（數量、單價、❌／✅）、已轉、運費、二補、總額」
// 例：「讀品交易所 醫生兔兔*2 ❌小甲蟲 20賣貨便 已轉1900」
// 只拆字，不查資料庫；角色要對到哪個商品由伺服器那邊決定（簡寫、「醫生 兔兔」分開打都在那邊處理）

export type Mark = "koca" | "myship" | "sold" | null;
export type ItemToken = { text: string; qty: number; price: number | null; mark: Mark; group?: string | null }; // group：品項（「鎌倉大佛 792/只 吉伊*1」的鎌倉大佛）
export type LedgerLine = {
  raw: string;
  agent: string;
  items: ItemToken[];
  paid: number[]; // 已轉（可以好幾筆）
  ship: number; // 賣貨便等運費
  extra2: number | null; // 二補金額
  need2: boolean; // 只寫「需二補」沒寫金額
  total: number | null; // 代購報的總額
  myship: number; // 「20賣貨便」：賣貨便的運費（取貨時付，不算欠代購）
  reserve: number; // 「留20賣貨便」：全部匯款扣掉這些，剩下的走賣貨便結帳
  skipped: string[]; // 看不懂的字
};

const half = (s: string) =>
  s
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[＊✕✖×xX]/g, (c, i, all) => (/\d/.test(all[i + 1] ?? "") ? "*" : c))
    .replace(/＊/g, "*")
    .replace(/，/g, ",")
    .replace(/[$＄]\s*(?=\d)/g, " ")
    .replace(/(總額|總共|共|已轉帳?|已付款?|已匯款?)\s+(?=\d)/g, "$1")
    .replace(/^\s*[・•●▪︎◦\-－–]+\s*/, "")
    .replace(/\uFE0F/g, "");

/** 看起來是金額、不是代購名稱（「留20賣貨便」「已付1585」）：以前拆錯建出來的代購也不要拿來比對 */
export const junkAgent = (n: string) => /\d/.test(n) && /賣貨便|運費|已付|已轉|已匯|留|剩|尾款|總額|總共|二補/.test(n);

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

type Compiled = { KOCA: RegExp; SOLD: RegExp; MYSHIP: RegExp; SYM: string; PAID: RegExp; SHIP1: RegExp; SHIP2: RegExp; SKIP: RegExp; AMT: RegExp; KEEP: RegExp };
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
    KEEP: new RegExp(`^(?:留|剩下?|尾款)([\\d,]+)元?(?:走|用)?(?:${ship})?$`),
    AMT: new RegExp(`^((?:留|剩下?|尾款)[\\d,]+元?(?:走|用)?(?:${ship})?|(?:${paid})[\\d,]+元?|[\\d,]+元?(?:${ship})|(?:${ship})[\\d,]+元?|(需)?二補([\\d,]+元?)?|(總額|總共|共)[\\d,]+元?|[\\d,]+元?(?:已付款?|已轉帳?|已匯款?|已付清|付清))$`),
  };
  cache.set(key, c);
  return c;
}

/** 一行字 → 一個代購；沒有代購名字或什麼都沒有就回傳 null */
export function parseLine(raw0: string, rules: LedgerRules = DEFAULT_RULES): LedgerLine | null {
  const raw = raw0.trim();
  if (!raw) return null;
  const { KOCA, SOLD, MYSHIP, SYM, PAID, SHIP1, SHIP2, SKIP, KEEP } = compile(rules);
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
  const line: LedgerLine = { raw, agent: "", items: [], paid: [], ship: 0, extra2: null, need2: false, total: null, myship: 0, reserve: 0, skipped: [] };
  let first = true;
  for (const tk of tokens) {
    let m: RegExpExecArray | null;
    if ((m = PAID.exec(tk))) {
      line.paid.push(num(m[1]));
      continue;
    }
    if ((m = KEEP.exec(tk))) {
      line.reserve += num(m[1]);
      continue;
    }
    if ((m = SHIP1.exec(tk)) || (m = SHIP2.exec(tk))) {
      line.ship += num(m[1]);
      if (/賣貨便/.test(tk)) line.myship += num(m[1]);
      continue;
    }
    // 「3453已付款」：金額寫在前面
    if ((m = /^([\d,]+)元?(?:已付款?|已轉帳?|已匯款?|已付清|付清)$/.exec(tk))) {
      line.paid.push(num(m[1]));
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
    // 「師傅兔兔護士醫生各1」：每一種各 N 隻（拆開在對商品時做）
    if ((m = /^(.+?)各\s*(\d+)\s*(?:隻|個)?$/.exec(t))) {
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
export function parseLedger(text: string, opts: { seriesFirst?: boolean; rules?: LedgerRules; seriesName?: string | null } = {}) {
  const rules = opts.rules ?? DEFAULT_RULES;
  const rows = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  let series: string | null = null;
  // seriesFirst：呼叫的人已經認出第一行是系列名稱
  if (opts.seriesFirst && rows.length) series = rows.shift()!;
  const lines: LedgerLine[] = [];
  const ignored: string[] = [];
  if (rows.some((r) => GROUP.test(half(r))) || (rows.length >= 3 && plainLine(rows[0], rules) && plainLine(rows[1], rules) && itemLine(rows[2]))) return { ...parseBlocks(rows, rules, opts.seriesName ?? null), block: true as const };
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
      prev.myship += extra.myship;
      if (extra.extra2 != null) prev.extra2 = (prev.extra2 ?? 0) + extra.extra2;
      prev.need2 ||= extra.need2;
      if (extra.total != null) prev.total = extra.total;
      prev.reserve += extra.reserve;
      continue;
    }
    const l = parseLine(r, rules);
    if (!l || (!l.items.length && !l.paid.length && l.total == null && !l.ship && l.extra2 == null && !l.reserve)) {
      ignored.push(r);
      continue;
    }
    lines.push(l);
  }
  return { series, lines, ignored, heads: [] as string[], block: false as const };
}

/** 只有名字的一行（系列或代購）：沒有數字、沒有 + * */
const plainLine = (r: string, rules: LedgerRules) => {
  const h = half(r).trim();
  return !!h && h.length <= 24 && !/\d|[+＋*×]/.test(h) && !compile(rules).AMT.test(h);
};
/** 一行角色：有 + 或 * 或「各1」或「醫生師傅1」這種 */
const itemLine = (r: string) => /[+＋*×]|各\s*\d|[^\d\s]\d{1,2}(?!\d)/.test(half(r));
/** 「醫生師傅1醫生兔兔1」→「醫生師傅*1 醫生兔兔*1」；「A+B 各1」→ 每個 1 隻 */
function expandItems(h: string) {
  // 官網訂單複製來的：「護士吊飾娃-兔兔 *1 515」→「護士吊飾娃兔兔515*1」（數量後面的 2～6 位數字是單價）
  h = h.replace(/(\S+?)\s*\*(\d+)\s+(\d{2,6})(?=\s|$)/g, "$1$3*$2").replace(/(\D)-(?=\D)/g, "$1");
  let each: number | null = null;
  const e = /各\s*(\d+)\s*(?:隻|個)?/.exec(h);
  if (e) {
    each = Number(e[1]);
    h = h.replace(e[0], " ");
  }
  h = h.replace(/\*(\d+)(?=[^\d\s+＋,、])/g, "*$1 ");
  h = h.replace(/([^\d\s+＋*×,、])(\d{1,2})(?!\d|\s*(?:賣貨便|運費|元|\/|只|隻|個))/g, "$1*$2 ");
  return { h, each };
}

/** 「鎌倉大佛 792/只 吉伊*1+兔兔*1+栗子*2」：品項、每隻價錢、角色*數量 */
const GROUP = /^(.+?)\s*([\d,]+)\s*元?\s*(?:\/|／|每)\s*(?:只|隻|個|件|顆)\s+(.+)$/;

/**
 * 一塊一塊的寫法：
 *   YUANS              ← 代購（可以接已轉）
 *   本舖 鎌倉店          ← 系列（可以不寫）
 *   鎌倉大佛 792/只 吉伊*1+兔兔*1+栗子*2
 *   繡球花頭 726/只 吉伊*2+小八*1
 *   已轉5000            ← 金額接到這個代購
 * 下一個代購再從名字那行開始
 */
const loose = (x: string) => half(x).toLowerCase().replace(/[\s()（）]/g, "");
/** 這行是不是系列名稱（一樣，或一個包含另一個） */
const sameSeries = (line: string, series: string) => {
  const a = loose(line);
  const b = loose(series);
  return !!a && !!b && (a === b || (a.length >= 2 && (a.includes(b) || b.includes(a))));
};

function parseBlocks(rows: string[], rules: LedgerRules, seriesName: string | null) {
  const { AMT } = compile(rules);
  const lines: LedgerLine[] = [];
  const ignored: string[] = [];
  let series: string | null = null;
  let cur: LedgerLine | null = null;
  let headers: string[] = [];
  let pre: string[] = []; // 名字那行下面、品項前面的金額行
  let heads: string[] = []; // 第一塊上面那兩行（代購、系列；順序可以反過來）
  const addAmounts = (l: LedgerLine, x: LedgerLine) => {
    l.paid.push(...x.paid);
    l.ship += x.ship;
    if (x.extra2 != null) l.extra2 = (l.extra2 ?? 0) + x.extra2;
    l.need2 ||= x.need2;
    if (x.total != null) l.total = x.total;
    l.reserve += x.reserve;
    l.myship += x.myship;
  };
  const start = (): LedgerLine | null => {
    if (!headers.length) return null;
        // 兩行：一行代購、一行系列（「系列在上、代購在下」也可以：跟系列名稱一樣的那行是系列）
        let ai = 0;
        if (headers.length >= 2 && seriesName && sameSeries(headers[0], seriesName) && !sameSeries(headers[1], seriesName)) ai = 1;
        if (!lines.length) heads = headers.slice(0, 2);
        const head = parseLine(headers[ai], rules);
        cur = { raw: headers[ai], agent: head?.agent ?? headers[ai], items: [], paid: [], ship: 0, extra2: null, need2: false, total: null, myship: 0, reserve: 0, skipped: [] };
        if (head) addAmounts(cur, head);
        for (const x of pre) addAmounts(cur, parseLine(`_ ${x}`, rules)!);
        if (pre.length) cur.raw += `\n${pre.join("\n")}`;
        pre = [];
        if (headers.length >= 2 && series == null) series = headers[1 - ai];
        ignored.push(...headers.slice(2));
        headers = [];
        lines.push(cur);
    return cur;
  };
  for (const r of rows) {
    const h = half(r);
    const g = GROUP.exec(h);
    if (g) {
      if (!cur) cur = start();
      if (!cur) {
        ignored.push(r);
        continue;
      }
      const sub = parseLine(`_ ${g[3]}`, rules);
      const price = num(g[2]);
      for (const it of sub?.items ?? []) cur.items.push({ ...it, group: g[1].trim(), price: it.price ?? price });
      if (sub) {
        addAmounts(cur, sub);
        cur.skipped.push(...sub.skipped);
      }
      cur.raw += `\n${r}`;
      continue;
    }
    const toks = h.split(/[\s、,]+/).filter(Boolean);
    if (toks.length && toks.every((x) => AMT.test(x))) {
      if (cur) {
        addAmounts(cur, parseLine(`_ ${r}`, rules)!);
        cur.raw += `\n${r}`;
      } else if (headers.length) pre.push(r);
      else ignored.push(r);
      continue;
    }
    // 一行角色（沒有每隻價錢）：「醫生師傅+醫生兔兔 各1」「醫生師傅1醫生兔兔1」
    if ((cur || headers.length >= 2) && !plainLine(r, rules) && itemLine(r)) {
      if (!cur) cur = start();
      if (!cur) {
        ignored.push(r);
        continue;
      }
      const { h: x, each } = expandItems(h);
      const sub = parseLine(`_ ${x}`, rules);
      for (const it of sub?.items ?? []) cur.items.push({ ...it, qty: each != null && it.qty === 1 ? each : it.qty });
      if (sub) {
        addAmounts(cur, sub);
        cur.skipped.push(...sub.skipped);
      }
      cur.raw += `\n${r}`;
      continue;
    }
    // 名字那行：新的一塊
    cur = null;
    headers.push(r);
  }
  ignored.push(...headers);
  return { series: series as string | null, lines, ignored, heads: heads as string[] };
}
