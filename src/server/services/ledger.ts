// 採購帳：一個系列一頁，一行一個代購（跟誰買、買了哪些、已轉多少）
// 背後照樣建採購團、記付款給代購、建商品，所以庫存、到貨、賺多少這些頁面都有資料
// KOCA／賣貨便上架、已賣：記成買家「KOCA」或「賣貨便」的訂單（上架＝待確認、已賣＝已確認），訂單明細備註記是哪一團的哪一項
import { BizError, type Tx } from "@/server/db";
import { audit, type Actor } from "./common";
import { normalizeKey, similarity } from "@/lib/normalize";
import { parseLedger, junkAgent, DEFAULT_RULES, type LedgerLine, type LedgerRules, type Mark } from "@/lib/ledger-parse";
import { createBatch, addBatchCost, deleteBatch, deleteBatchCost } from "./purchase";
import { addSupplierPayment } from "./supplier-payments";
import { createProduct } from "./catalog";
import { createOrder, cancelItemQty, updateItem } from "./orders";
import { recomputeOrder } from "./recompute";
import { batchPaySummary, cancelBatchItem, restoreCancelled, recordRefund } from "./batch-ops";
import { resolveBuyer } from "./quick-sale";

export const KOCA_BUYER = "KOCA";
export const MYSHIP_BUYER = "賣貨便";
export type Channel = "KOCA" | "賣貨便";
const channelOf = (s: string | null | undefined): Channel => (s === "賣貨便" ? "賣貨便" : "KOCA");
const LEDGER_TAG = "採購帳";
const itemNote = (batchItemId: string) => `ledger:${batchItemId}`;

type SeriesProduct = { id: string; name: string; estCostTwd: number | null; salePriceTwd: number | null; keys: string[]; bag: string; pre: string };

async function seriesProducts(t: Tx, categoryId: string): Promise<SeriesProduct[]> {
  const ps = await t.product.findMany({ where: { archivedAt: null, categories: { some: { categoryId } } }, include: { aliases: true, productType: { select: { name: true } } }, orderBy: { name: "asc" } });
  // 這系列每個商品名稱前面都一樣的字（例：「醫生&護士」）：比對時拿掉，只看「師傅 醫生吊娃」這種有分別的部分
  const names = ps.map((p) => normalizeKey(p.name));
  // 一半以上（至少 3 個）商品都有的開頭字，取最長的
  let lcp = "";
  const need = Math.max(3, Math.ceil(names.length / 2));
  for (const n of names)
    for (let L = Math.min(n.length - 1, 12); L >= 2 && L > lcp.length; L--) {
      const pre = n.slice(0, L);
      if (names.filter((x) => x.startsWith(pre)).length >= need) {
        lcp = pre;
        break;
      }
    }
  return ps.map((p) => {
    const n = normalizeKey(p.name);
    return {
      id: p.id,
      name: p.name,
      estCostTwd: p.estCostTwd,
      salePriceTwd: p.salePriceTwd,
      keys: [n, ...p.aliases.map((a) => a.normalized)].filter(Boolean),
      bag: (lcp && n.startsWith(lcp) ? n.slice(lcp.length) : n) + normalizeKey(p.productType?.name ?? ""),
      pre: lcp,
    };
  });
}

type Hit = { status: "exact" | "ambiguous" | "none"; product: SeriesProduct | null; candidates: SeriesProduct[] };

/** 角色的不同叫法（吉伊卡哇）：對不到時換成別的叫法再試一次 */
const NICK = [
  ["兔兔", "烏薩奇", "烏薩其", "usagi"],
  ["小八", "八千代", "hachiware"],
  ["吉伊", "吉伊卡哇", "chiikawa"],
  ["小桃", "桃桃", "飛鼠", "momonga"],
  ["栗子", "栗子饅頭", "kurimanju"],
  ["獅薩", "shisa"],
];
function nickVariants(text: string) {
  const out = new Set<string>();
  for (const g of NICK) for (const a of g) if (text.toLowerCase().includes(a)) for (const b of g) if (b !== a) out.add(text.toLowerCase().replace(a, b));
  return [...out];
}

function findProduct(ps: SeriesProduct[], text: string): Hit {
  const h = findProduct0(ps, text);
  if (h.status === "exact") return h;
  for (const v of nickVariants(text)) {
    const x = findProduct0(ps, v);
    if (x.status === "exact") return x;
  }
  return h;
}

/** 一個字對到這系列的哪個商品：完全一樣 → 只有一個包含它的 → 很像的列出來讓人選 */
function findProduct0(ps: SeriesProduct[], text: string): Hit {
  const k = normalizeKey(text);
  if (!k) return { status: "none", product: null, candidates: [] };
  const exact = ps.filter((p) => p.keys.includes(k));
  if (exact.length === 1) return { status: "exact", product: exact[0], candidates: exact };
  if (exact.length > 1) return { status: "ambiguous", product: null, candidates: exact };
  const contains = ps.filter((p) => p.keys.some((x) => k.length >= 2 && (x.includes(k) || k.includes(x))));
  if (contains.length === 1) return { status: "exact", product: contains[0], candidates: contains };
  // 「醫生師傅」→「醫生&護士師傅 醫生吊娃」：拿掉大家都有的前面幾個字後，打的字都有出現、而且只有一個
  const bag = (list: SeriesProduct[]) => list.filter((p) => k.length >= 2 && [...k].every((ch) => p.bag.includes(ch)));
  const inBag = bag(contains.length ? contains : ps);
  if (inBag.length === 1) return { status: "exact", product: inBag[0], candidates: inBag };
  if (contains.length > 1) return { status: "ambiguous", product: null, candidates: inBag.length ? inBag : contains };
  if (inBag.length > 1) return { status: "ambiguous", product: null, candidates: inBag };
  // 字差一點（官網寫「護士吊飾娃-兔兔」、這裡叫「兔兔 護士吊娃」）：打的字八成以上都有、而且明顯比別的像
  if (k.length >= 4) {
    const score = (p: SeriesProduct) => [...k].filter((ch) => p.bag.includes(ch)).length / k.length;
    const ranked = ps.map((p) => ({ p, s: score(p) })).filter((x) => x.s >= 0.8).sort((a, b) => b.s - a.s);
    if (ranked.length === 1 || (ranked.length > 1 && ranked[0].s - ranked[1].s >= 0.15)) return { status: "exact", product: ranked[0].p, candidates: [ranked[0].p] };
    if (ranked.length > 1) return { status: "ambiguous", product: null, candidates: ranked.slice(0, 8).map((x) => x.p) };
  }
  // 官網名稱「和服吊飾娃-吉伊」：後面是角色、前面是款式。先找有這個角色的，再看款式字對到哪一個（吊飾娃≈吊娃）
  const cs = charStyle(ps, k);
  if (cs) return cs;
  // 少打字、順序不同：「醫生兔兔」→「醫生&護士 兔兔醫生 吊娃」；列出來給人選（不自動猜）
  const loose = ps.filter((p) => k.length >= 2 && p.keys.some((x) => subseq(k, x) || [...k].every((ch) => x.includes(ch))));
  const near = ps
    .map((p) => ({ p, s: Math.max(...p.keys.map((x) => similarity(x, k))) }))
    .filter((x) => x.s >= 0.5)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.p);
  return { status: "none", product: null, candidates: [...new Map([...loose, ...near].map((p) => [p.id, p])).values()].slice(0, 8) };
}

const GENERIC_STYLE = new Set(["吊娃", "吊飾", "娃娃", "吊飾娃"]);
function charStyle(ps: SeriesProduct[], k: string): Hit | null {
  if (k.length < 3) return null;
  for (let L = k.length - 1; L >= 2; L--) {
    const tail = k.slice(-L);
    const style = k.slice(0, -L).replace(/吊飾娃/g, "吊娃");
    if (!style) continue;
    for (const ch of [tail, ...nickVariants(tail)]) {
      const has = ps.filter((p) => p.bag.includes(ch));
      if (!has.length) continue;
      // 款式：商品名稱拿掉角色剩下的字（「吊娃」「舞妓」），整段出現在通知的款式字裡才算
      const part = (p: SeriesProduct) => p.bag.replace(ch, "");
      const strong = has.filter((p) => part(p).length >= 2 && style.includes(part(p)));
      const special = strong.filter((p) => !GENERIC_STYLE.has(part(p)));
      if (special.length === 1) return { status: "exact", product: special[0], candidates: special };
      if (special.length > 1) return { status: "ambiguous", product: null, candidates: special.slice(0, 8) };
      if (strong.length === 1) {
        // 只對到「吊娃」這種通用字：剩下的字（例「伏見店限定」）不是系列名稱裡的字，就是別款，不猜
        const pre = has[0].pre;
        const left = [...style.replace(part(strong[0]), "")].filter((c) => !pre.includes(c));
        if (left.length < 2) return { status: "exact", product: strong[0], candidates: strong };
      }
      return { status: "ambiguous", product: null, candidates: (strong.length ? strong : has).slice(0, 8) };
    }
  }
  return null;
}

export type ResolvedItem = {
  text: string; // 打的字（含前面帶過來的「醫生」）
  qty: number;
  price: number | null; // 這家的單價（打了數字的）或商品預設單價
  priceFrom: "line" | "default" | "split" | null;
  mark: Mark;
  productId: string | null;
  productName: string | null;
  status: "exact" | "ambiguous" | "new";
  candidates: { id: string; name: string }[];
};

export type ResolvedLine = {
  raw: string;
  agent: string;
  items: ResolvedItem[];
  paid: number;
  ship: number;
  extra2: number;
  need2: boolean;
  reserve: number; // 留多少走賣貨便
  keep: number; // 走賣貨便結帳、不算欠代購的：留的＋賣貨便運費
  paidAuto: boolean; // 沒寫已轉、只寫「留20賣貨便」：已轉＝應付－留的
  total: number; // 應付
  totalGiven: number | null;
  warnings: string[];
  noAgent: boolean; // 最前面寫的是角色、不是代購名稱
};

/** 品項＋角色：名稱（或別名）同時有這兩個字的商品；新建時名稱＝「品項 角色」 */
function findGrouped(ps: SeriesProduct[], group: string, char: string): { hit: Hit; name: string } {
  const name = `${group} ${char}`;
  const g = normalizeKey(group);
  const c = normalizeKey(char);
  const direct = findProduct(ps, name);
  if (direct.status === "exact" && direct.product!.keys.some((k) => k === g + c)) return { hit: direct, name };
  const both = ps.filter((p) => p.keys.some((k) => k.includes(g) && k.includes(c)));
  if (both.length === 1) return { hit: { status: "exact", product: both[0], candidates: both }, name };
  if (both.length > 1) {
    // 「兔兔」也對到「兔兔 S」：名字最短（最剛好）的那個只有一個就用它
    const len = (p: SeriesProduct) => Math.min(...p.keys.filter((k) => k.includes(g) && k.includes(c)).map((k) => k.length));
    const best = Math.min(...both.map(len));
    const top = both.filter((p) => len(p) === best);
    if (top.length === 1 && best === g.length + c.length) return { hit: { status: "exact", product: top[0], candidates: both }, name };
    return { hit: { status: "ambiguous", product: null, candidates: both }, name };
  }
  // 對不到：不列「很像的」（鎌倉大佛 栗子 跟 鎌倉大佛 吉伊 很像但不是同一個），一起問要不要新建
  return { hit: { status: "none", product: null, candidates: [] }, name };
}

/**
 * 把一行的角色對到商品；「醫生 兔兔 師傅」這種分開打的：
 * 「醫生」單獨對到好幾個 → 當成前綴，接下來的「兔兔」先試「醫生兔兔」
 */
/** 「師傅兔兔護士醫生」拆成 種類×角色，每個組合都剛好對到一個商品才算 */
function crossSplit(ps: SeriesProduct[], text: string): SeriesProduct[] | null {
  const k = normalizeKey(text);
  if (k.length < 4 || k.length > 14) return null;
  const segs: string[][] = [];
  const walk = (i: number, acc: string[]) => {
    if (segs.length > 200) return;
    if (i === k.length) {
      if (acc.length >= 3) segs.push(acc);
      return;
    }
    for (const n of [2, 3]) if (i + n <= k.length) walk(i + n, [...acc, k.slice(i, i + n)]);
  };
  walk(0, []);
  for (const pcs of segs) {
    if (pcs.length > 6) continue;
    for (let mask = 1; mask < (1 << pcs.length) - 1; mask++) {
      const types = pcs.filter((_, i) => mask & (1 << i));
      const chars = pcs.filter((_, i) => !(mask & (1 << i)));
      if (types.length > chars.length) continue;
      const got: SeriesProduct[] = [];
      let ok = true;
      for (const ty of types) {
        for (const ch of chars) {
          const h = findProduct(ps, ty + ch);
          const h2 = h.status === "exact" ? h : findProduct(ps, ch + ty);
          if (h2.status !== "exact" || !h2.product || got.some((g) => g.id === h2.product!.id)) {
            ok = false;
            break;
          }
          got.push(h2.product);
        }
        if (!ok) break;
      }
      if (ok && got.length >= 2) return got;
    }
  }
  return null;
}

function resolveItems(ps: SeriesProduct[], line: LedgerLine) {
  const out: ResolvedItem[] = [];
  let prefix = "";
  for (const it of line.items) {
    if (it.group) {
      // 「鎌倉大佛 吉伊」：品項＋角色一起對
      const { hit, name } = findGrouped(ps, it.group, it.text);
      const p = hit.product;
      out.push({
        text: name,
        qty: it.qty,
        price: it.price ?? p?.estCostTwd ?? null,
        priceFrom: it.price != null ? "line" : p?.estCostTwd != null ? "default" : null,
        mark: it.mark,
        productId: p?.id ?? null,
        productName: p?.name ?? null,
        status: hit.status === "exact" ? "exact" : hit.status === "ambiguous" ? "ambiguous" : "new",
        candidates: hit.candidates.map((c) => ({ id: c.id, name: c.name })),
      });
      continue;
    }
    let text = it.text;
    let hit: Hit | null = null;
    if (prefix) {
      const h = findProduct(ps, prefix + it.text);
      if (h.status === "exact") {
        hit = h;
        text = prefix + it.text;
      }
    }
    if (!hit) {
      const h = findProduct(ps, it.text);
      if (h.status === "ambiguous" && it.qty === 1 && it.price == null && !it.mark && h.candidates.length >= 2 && normalizeKey(it.text).length <= 2 && h.candidates.every((c) => normalizeKey(c.name).startsWith(normalizeKey(it.text)))) {
        // 只有前綴（醫生、護士）：記住，套到後面的角色
        prefix = it.text;
        continue;
      }
      hit = h;
      if (h.status !== "exact" && prefix) text = prefix + it.text;
    }
    // 「師傅兔兔護士醫生」：種類×角色 每一種（醫生師傅、醫生兔兔、護士師傅、護士兔兔）
    if ((hit.status !== "exact" || normalizeKey(it.text).length >= 6) && !it.group && !(hit.status === "exact" && normalizeKey(hit.product!.name) === normalizeKey(it.text))) {
      const cross = crossSplit(ps, it.text);
      if (cross) {
        for (const p of cross) out.push({ text: p.name, qty: it.qty, price: it.price ?? p.estCostTwd ?? null, priceFrom: it.price != null ? "line" : p.estCostTwd != null ? "default" : null, mark: it.mark, productId: p.id, productName: p.name, status: "exact", candidates: [] });
        continue;
      }
    }
    const p = hit.product;
    out.push({
      text,
      qty: it.qty,
      price: it.price ?? p?.estCostTwd ?? null,
      priceFrom: it.price != null ? "line" : p?.estCostTwd != null ? "default" : null,
      mark: it.mark,
      productId: p?.id ?? null,
      productName: p?.name ?? null,
      status: hit.status === "exact" ? "exact" : hit.status === "ambiguous" ? "ambiguous" : "new",
      candidates: hit.candidates.map((c) => ({ id: c.id, name: c.name })),
    });
  }
  return out;
}

function money(line: LedgerLine, items: ResolvedItem[]): Pick<ResolvedLine, "total" | "totalGiven" | "warnings" | "items"> {
  const warnings: string[] = [];
  const extra = line.ship + (line.extra2 ?? 0);
  // 沒單價的：有寫總額就把剩下的平均分；沒寫就提醒
  const unknown = items.filter((i) => i.price == null);
  if (unknown.length && line.total != null) {
    const known = items.filter((i) => i.price != null).reduce((a, i) => a + i.price! * i.qty, 0);
    const q = unknown.reduce((a, i) => a + i.qty, 0);
    // 平均分（取整數），分不完的零頭一隻一隻加 1 元，加起來剛好等於總額
    const rest = Math.max(0, line.total - extra - known);
    const each = Math.floor(rest / q);
    let left = rest - each * q;
    for (const i of unknown) {
      i.price = each;
      i.priceFrom = "split";
    }
    for (const i of [...unknown].sort((a, b) => a.qty - b.qty)) {
      if (left <= 0) break;
      if (i.qty <= left) {
        i.price = each + 1;
        left -= i.qty;
      }
    }
  } else if (unknown.length && line.paid.reduce((a, x) => a + x, 0) + line.reserve - items.filter((i) => i.price != null).reduce((a, i) => a + i.price! * i.qty, 0) > 0) {
    // 沒寫單價（商品也沒有預設價）、有寫已轉：已轉（＋留給賣貨便的）扣掉有價錢的，平均分給沒價錢的（賣貨便運費另外算）
    const known = items.filter((i) => i.price != null).reduce((a, i) => a + i.price! * i.qty, 0);
    const rest = line.paid.reduce((a, x) => a + x, 0) + line.reserve - known;
    const q = unknown.reduce((a, i) => a + i.qty, 0);
    // 能分成 5 的倍數就用 5 的倍數（1630 → 540、545、545），多的加在後面幾隻
    const unit = rest % 5 === 0 ? 5 : 1;
    const each = Math.floor(rest / unit / q) * unit;
    let left = rest - each * q;
    for (const i of unknown) {
      i.price = each;
      i.priceFrom = "split";
    }
    for (const i of [...unknown].reverse()) {
      if (left >= i.qty * unit) {
        i.price! += unit;
        left -= i.qty * unit;
      }
    }
    // 剩一點零頭（例：最後是 2 隻、只剩 5 元）：加在一隻上
    if (left > 0) {
      const one = [...unknown].reverse().find((i) => i.qty === 1) ?? unknown[unknown.length - 1];
      one.price! += Math.round(left / one.qty);
    }
  } else if (unknown.length) warnings.push(`${unknown.map((i) => i.text).join("、")} 沒有單價（可以在角色後面直接寫，例：小甲蟲458）`);
  const goods = items.reduce((a, i) => a + (i.price ?? 0) * i.qty, 0);
  const calc = goods + extra;
  if (line.total != null && Math.abs(line.total - calc) > 0 && !unknown.length) warnings.push(`寫的總額 ${line.total.toLocaleString()} 跟單價算的 ${calc.toLocaleString()} 不一樣，照寫的總額`);
  return { items, total: line.total ?? calc, totalGiven: line.total, warnings };
}

/** 打字時即時看「看得懂什麼」：不寫資料 */
// 通知上的名稱對到帳上哪個商品（對不到就是 null，記下來時會再問）
export async function matchProductNames(t: Tx, categoryId: string, names: string[]): Promise<(string | null)[]> {
  const ps = await seriesProducts(t, categoryId);
  return names.map((n) => {
    const h = findProduct(ps, n);
    return h.status === "exact" && h.product ? h.product.name : null;
  });
}

/** 收款通知跟帳上對：這個代購在這系列已經記過的（預定時記的）不重複記；沒買到、帳上有的要砍 */
export async function noticeReconcile(t: Tx, input: { owner: string | null; agent: string; categoryId: string; bought: { key: string; qty: number }[]; missed: { key: string; qty: number }[]; restMissed?: boolean }) {
  const ps = await seriesProducts(t, input.categoryId);
  const ak = normalizeKey(input.agent);
  const bs = await t.purchaseBatch.findMany({
    where: { status: { not: "CANCELLED" }, ...(input.owner ? { orderedById: input.owner } : {}), OR: [{ categoryId: input.categoryId }, { items: { some: { categoryId: input.categoryId } } }] },
    orderBy: { createdAt: "asc" },
    select: { id: true, categoryId: true, supplier: true, supplierRef: { select: { name: true } }, items: { select: { id: true, productId: true, qty: true, cancelledQty: true, categoryId: true, product: { select: { name: true } } } } },
  });
  // 帳上還沒砍的（這個代購、這個系列）
  type E = { batchItemId: string; productId: string; name: string; left: number };
  const pool: E[] = [];
  const mine = bs.filter((x) => normalizeKey(x.supplierRef?.name ?? x.supplier ?? "") === ak);
  for (const b of mine)
    for (const i of b.items) {
      if ((b.categoryId !== input.categoryId && i.categoryId !== input.categoryId) || i.qty - i.cancelledQty <= 0) continue;
      pool.push({ batchItemId: i.id, productId: i.productId, name: i.product.name, left: i.qty - i.cancelledQty });
    }
  // 帳上的商品也拿來比（帳上可能是另一個同名、或不在這系列的商品）
  const poolPs: SeriesProduct[] = [...new Map(pool.map((e) => [e.productId, e])).values()].map((e) => {
    const n = normalizeKey(e.name);
    const sp = ps.find((p) => p.id === e.productId);
    return sp ?? { id: e.productId, name: e.name, estCostTwd: null, salePriceTwd: null, keys: [n], bag: ps[0]?.pre && n.startsWith(ps[0].pre) ? n.slice(ps[0].pre.length) : n, pre: ps[0]?.pre ?? "" };
  });
  const match = (k: string) => {
    const h = findProduct(ps, k);
    const p = h.status === "exact" ? h.product : null;
    const inPool = poolPs.length ? findProduct(poolPs, k) : null;
    const pp = inPool?.status === "exact" ? inPool.product : null;
    // 同名就當同一個
    const ids = new Set<string>([...(p ? [p.id] : []), ...(pp ? [pp.id] : []), ...(p ? poolPs.filter((x) => normalizeKey(x.name) === normalizeKey(p.name)).map((x) => x.id) : [])]);
    return { p: p ?? pp, ids };
  };
  const take = (ids: Set<string>, n: number) => {
    let got = 0;
    for (const e of pool) {
      if (!ids.has(e.productId) || got >= n) continue;
      const q = Math.min(e.left, n - got);
      e.left -= q;
      got += q;
    }
    return got;
  };
  const bought = input.bought.map((b) => {
    const m = match(b.key);
    const already = take(m.ids, b.qty);
    return { key: b.key, name: m.p?.name ?? null, already, add: b.qty - already };
  });
  const cuts: { name: string; qty: number }[] = [];
  const missedFree: string[] = [];
  for (const mi of input.missed) {
    const m = match(mi.key);
    const before = pool.filter((e) => m.ids.has(e.productId)).map((e) => ({ name: e.name, left: e.left }));
    const q = take(m.ids, mi.qty);
    if (q > 0) cuts.push({ name: before.find((x) => x.left > 0)?.name ?? m.p!.name, qty: q });
    else missedFree.push(mi.key);
  }
  // 「其他都沒買到」：帳上還沒對到的（預定時記的）全部砍
  if (input.restMissed) {
    const rest = new Map<string, number>();
    for (const e of pool) {
      if (e.left <= 0) continue;
      rest.set(e.name, (rest.get(e.name) ?? 0) + e.left);
      e.left = 0;
    }
    for (const [name, qty] of rest) {
      const c = cuts.find((x) => x.name === name);
      if (c) c.qty += qty;
      else cuts.push({ name, qty });
    }
  }
  // 帳上還有、但這次通知沒對到的錢（可能是同一批但名稱對不起來）
  const { batchPaySummary } = await import("./batch-ops");
  const pay = await batchPaySummary(t, mine.map((b) => b.id));
  const oldDue = mine.reduce((a, b) => a + (pay.get(b.id)?.dueTwd ?? 0), 0);
  const inCat = mine.filter((b) => b.categoryId === input.categoryId).map((b) => b.id);
  const oldJp = inCat.length ? (await t.batchCost.findMany({ where: { batchId: { in: inCat }, kind: "JP_DOMESTIC_SHIPPING" }, select: { amount: true } })).reduce((a, c) => a + c.amount, 0) : 0;
  return { bought, cuts, missedFree, oldDue, oldJp };
}

export async function previewLedger(t: Tx, input: { categoryId: string; text: string; seriesFirst?: boolean }) {
  const catName = (await t.category.findUnique({ where: { id: input.categoryId }, select: { name: true } }))?.name ?? null;
  const parsed = parseLedger(input.text, { seriesFirst: input.seriesFirst, rules: await getLedgerRules(t), seriesName: catName });
  const ps = await seriesProducts(t, input.categoryId);
  const lines: ResolvedLine[] = parsed.lines.map((l) => {
    const m = money(l, resolveItems(ps, l));
    const agentName = l.agent.replace(/\d{2,6}(\*\d+)?$/, "").replace(/\*\d+$/, "");
    const agentHit = findProduct(ps, agentName);
    const noAgent = agentHit.status === "exact" && normalizeKey(agentHit.product!.name) === normalizeKey(agentName);
    if (noAgent) m.warnings.unshift(`「${agentName}」是角色：最前面要先寫跟誰買（代購名稱），例：QQ ${l.raw}`);
    const given = l.paid.reduce((a, x) => a + x, 0);
    // 「留20賣貨便」：全部匯款扣掉 20，剩下的走賣貨便結帳（有寫已轉就照寫的）
    const paidAuto = l.reserve > 0 && !l.paid.length;
    return { noAgent, raw: l.raw, agent: l.agent, paid: paidAuto ? Math.max(0, m.total - l.reserve) : given, reserve: l.reserve, keep: l.reserve + l.myship, paidAuto, ship: l.ship, extra2: l.extra2 ?? 0, need2: l.need2, ...m, warnings: [...m.warnings, ...(l.skipped.length ? [`看不懂：${l.skipped.join(" ")}`] : [])] };
  });
  // 記住的簡稱換成全名（「星願」→「星願日本代購」）
  for (const l of lines) if (!l.noAgent) l.agent = (await agentExact(t, l.agent)) ?? l.agent;
  return { series: parsed.series, lines, ignored: parsed.ignored };
}

export type CommitItem = { productId: string | null; newName?: string | null; qty: number; price: number | null; mark: Mark };
export type CommitLine = { agent: string; items: CommitItem[]; paid: number; ship: number; extra2: number; need2: boolean; raw: string; jpShip?: number; reserve?: number };

/**
 * 記下來：每一行建一個採購團（這個人的、這個系列）；沒有的商品照名字新建
 * 回傳建好的採購團和 KOCA 訂單，給「復原」用
 */
export async function commitLedger(t: Tx, actor: Actor, input: { categoryId: string; owner: string | null; lines: CommitLine[]; idemKey: string }) {
  if (!input.idemKey || input.idemKey.length < 8) throw new BizError("缺少送出識別碼");
  const done = await t.appSetting.findUnique({ where: { key: `ledger:done:${input.idemKey}` } });
  if (done) return JSON.parse(done.value) as { batchIds: string[]; orderIds: string[]; duplicated?: boolean };
  const cat = await t.category.findUnique({ where: { id: input.categoryId }, select: { id: true, name: true } });
  if (!cat) throw new BizError("找不到系列");
  if (!input.lines.length) throw new BizError("沒有要記的");
  const batchIds: string[] = [];
  const orderIds: string[] = [];
  const created = new Map<string, string>(); // 這次新建的商品：同名只建一次
  for (const l of input.lines) {
    if (!l.agent.trim()) throw new BizError("有一行沒有代購名稱");
    if (junkAgent(l.agent)) throw new BizError(`「${l.agent}」看起來是金額，不是代購名稱。代購名稱要寫在最前面`);
    const items: { productId: string; qty: number; unitCost: number; mark: Mark }[] = [];
    for (const it of l.items) {
      let pid = it.productId;
      if (!pid) {
        const name = (it.newName ?? "").trim();
        if (!name) throw new BizError("有角色還沒選要對到哪個商品");
        pid = created.get(name) ?? null;
        if (!pid) {
          const p = await createProduct(t, actor, { name, categoryIds: [cat.id], estCostTwd: it.price ?? null });
          pid = p.id;
          created.set(name, pid);
        }
      }
      if (!Number.isInteger(it.qty) || it.qty <= 0) throw new BizError("數量要是正整數");
      items.push({ productId: pid, qty: it.qty, unitCost: Math.max(0, Math.round(it.price ?? 0)), mark: it.mark });
    }
    const b = await createBatch(t, actor, {
      name: `${l.agent} ${cat.name}`,
      supplier: l.agent.trim(),
      categoryId: cat.id,
      orderedById: input.owner,
      ownership: "PERSONAL",
      notes: [`${LEDGER_TAG}：${l.raw}`, l.need2 ? "需二補" : null, (l.reserve ?? 0) > 0 ? `留 ${l.reserve} 走賣貨便` : null].filter(Boolean).join("\n"),
      items: items.map((i) => ({ productId: i.productId, qty: i.qty, unitCost: i.unitCost, currency: "TWD" })),
    });
    batchIds.push(b.id);
    // 採購帳記的＝代購說買到了：直接算「一定到」（不用再去對單）；沒買到的之後用「沒買到」砍
    for (const it of await t.purchaseBatchItem.findMany({ where: { batchId: b.id }, select: { id: true, qty: true } })) await t.purchaseBatchItem.update({ where: { id: it.id }, data: { confirmedQty: it.qty } });
    if (l.ship > 0) await addBatchCost(t, actor, { batchId: b.id, kind: "TW_DOMESTIC_SHIPPING", currency: "TWD", amount: l.ship, method: "BY_QTY", note: "賣貨便" });
    if (l.extra2 > 0) await addBatchCost(t, actor, { batchId: b.id, kind: "OTHER", currency: "TWD", amount: l.extra2, method: "BY_QTY", note: "二補" });
    if ((l.jpShip ?? 0) > 0) await addBatchCost(t, actor, { batchId: b.id, kind: "JP_DOMESTIC_SHIPPING", currency: "TWD", amount: l.jpShip!, method: "BY_QTY", note: "日本境內運費平攤" });
    if (l.paid > 0) await addSupplierPayment(t, actor, { batchId: b.id, paidById: input.owner, paidAt: new Date(), amount: l.paid, currency: "TWD", note: LEDGER_TAG, dedupeKey: `ledger:${input.idemKey}:${b.id}` });
    // ❌ KOCA 上架、⭕ 賣貨便上架、✅ 已賣：記到哪一團的哪一項
    const bItems = await t.purchaseBatchItem.findMany({ where: { batchId: b.id }, select: { id: true, productId: true } });
    for (const i of items.filter((x) => x.mark)) {
      const bi = bItems.find((x) => x.productId === i.productId);
      if (!bi) continue;
      const o = await setStatus(t, actor, { owner: input.owner, batchItemId: bi.id, productId: i.productId, qty: i.qty, to: i.mark!, price: null, categoryId: cat.id });
      if (o) orderIds.push(o);
    }
  }
  const result = { batchIds, orderIds };
  await t.appSetting.create({ data: { key: `ledger:done:${input.idemKey}`, value: JSON.stringify(result) } });
  await audit(t, actor, "ledger.commit", "Category", cat.id, { batches: batchIds.length });
  return result;
}

/** 復原剛剛記的：刪掉建好的採購團、取消 KOCA 訂單 */
export async function undoLedger(t: Tx, actor: Actor, input: { batchIds: string[]; orderIds: string[] }) {
  const { cancelOrder } = await import("./orders");
  for (const id of input.orderIds) {
    const o = await t.order.findUnique({ where: { id }, select: { cancelledAt: true } });
    if (o && !o.cancelledAt) await cancelOrder(t, actor, { orderId: id, reason: "採購帳復原" });
  }
  for (const id of input.batchIds) {
    const b = await t.purchaseBatch.findUnique({ where: { id }, select: { id: true } });
    if (b) await deleteBatch(t, actor, id);
  }
  return { batches: input.batchIds.length };
}

export type Status = "hand" | "koca" | "myship" | "sold";

/**
 * 改某一團某一項的狀態（qty 隻）：
 * - koca／myship：上架（開一筆待確認訂單，買家「KOCA」或「賣貨便」）；本來上架在另一邊的先移過來
 * - sold：上架中的先轉成已賣；不夠的再開已確認訂單（channel：在哪賣掉，沒給就 KOCA）
 * - hand：把這一項的上架／已賣取消（還沒出貨的）
 */
export async function setStatus(t: Tx, actor: Actor, input: { owner: string | null; batchItemId: string; productId: string; qty: number; to: Status; price: number | null; categoryId: string | null; channel?: Channel | null }): Promise<string | null> {
  const note = itemNote(input.batchItemId);
  const open = await t.orderItem.findMany({
    where: { notes: note, order: { cancelledAt: null } },
    include: { order: { select: { id: true, confirmation: true, salesChannel: true } } },
    orderBy: { createdAt: "asc" },
  });
  const openQty = (i: (typeof open)[number]) => i.qty - i.cancelledQtyCache - i.shippedQtyCache;
  const cancel = async (rows: typeof open, qty: number, reason: string) => {
    let left = qty;
    for (const i of [...rows].reverse()) {
      const q = Math.min(left, openQty(i));
      if (q <= 0) continue;
      await cancelItemQty(t, actor, { orderItemId: i.id, qty: q, reason, silent: true });
      left -= q;
      if (left <= 0) break;
    }
  };
  if (input.to === "hand") {
    await cancel(open, input.qty, "採購帳：改回在手上");
    return null;
  }
  let left = input.qty;
  let channel: Channel = input.channel ?? "KOCA";
  if (input.to === "koca" || input.to === "myship") {
    channel = input.to === "koca" ? "KOCA" : "賣貨便";
    // 從另一邊移過來：另一邊上架中的先下架
    const other = open.filter((x) => x.order.confirmation === "PENDING" && channelOf(x.order.salesChannel) !== channel);
    await cancel(other, input.qty, `採購帳：改到${channel}上架`);
  }
  if (input.to === "sold") {
    const listed = open.filter((x) => x.order.confirmation === "PENDING");
    if (!input.channel && listed[0]) channel = channelOf(listed[0].order.salesChannel);
    for (const i of listed) {
      if (left <= 0) break;
      const q = Math.min(left, openQty(i));
      if (q <= 0) continue;
      // 整筆轉已賣（上架中的訂單一筆一項）
      await t.order.update({ where: { id: i.order.id }, data: { confirmation: "CONFIRMED", ...(input.channel ? { salesChannel: input.channel } : {}) } });
      if (input.price != null && input.price !== i.unitPrice) await updateItem(t, actor, i.id, { unitPrice: input.price });
      await recomputeOrder(t, i.order.id);
      left -= q;
    }
    if (left <= 0) return null;
  }
  const buyer = await resolveBuyer(t, actor, channel === "賣貨便" ? MYSHIP_BUYER : KOCA_BUYER);
  const product = await t.product.findUnique({ where: { id: input.productId }, select: { salePriceTwd: true } });
  const listing = input.to !== "sold";
  const o = await createOrder(t, actor, {
    buyerId: buyer.id,
    source: "MANUAL",
    confirmation: listing ? "PENDING" : "CONFIRMED",
    notes: listing ? `採購帳：${channel} 上架中` : `採購帳：${channel} 已賣`,
    items: [{ productId: input.productId, qty: left, unitPrice: input.price ?? product?.salePriceTwd ?? 0, categoryId: input.categoryId, notes: note }],
  });
  await t.order.update({ where: { id: o.id }, data: { salesChannel: channel } });
  if (input.owner) await t.orderItem.updateMany({ where: { orderId: o.id }, data: { ownerKey: input.owner } });
  return o.id;
}

/** 頁面用：這個人在這系列的每個代購（採購團）＋每個角色統計＋合計 */
export async function ledgerView(t: Tx, input: { categoryId: string; owner: string | null }) {
  const batches = await t.purchaseBatch.findMany({
    where: { categoryId: input.categoryId, status: { not: "CANCELLED" }, ...(input.owner ? { orderedById: input.owner } : {}) },
    orderBy: { createdAt: "asc" },
    include: {
      supplierRef: { select: { name: true } },
      items: { include: { product: { select: { id: true, name: true } } }, orderBy: { createdAt: "asc" } },
      costs: { select: { amount: true, note: true, kind: true, currency: true } },
    },
  });
  const pay = await batchPaySummary(t, batches.map((b) => b.id));
  const itemIds = batches.flatMap((b) => b.items.map((i) => i.id));
  const marks = itemIds.length
    ? await t.orderItem.findMany({ where: { notes: { in: itemIds.map(itemNote) }, order: { cancelledAt: null } }, select: { notes: true, qty: true, cancelledQtyCache: true, shippedQtyCache: true, order: { select: { confirmation: true, salesChannel: true } } } })
    : [];
  const markOf = (bid: string) => {
    let koca = 0;
    let myship = 0;
    let sold = 0;
    for (const m of marks.filter((x) => x.notes === itemNote(bid))) {
      const q = m.qty - m.cancelledQtyCache;
      if (q <= 0) continue;
      if (m.order.confirmation !== "PENDING") sold += q;
      else if (channelOf(m.order.salesChannel) === "賣貨便") myship += q;
      else koca += q;
    }
    return { koca, myship, sold };
  };
  const rows = batches.map((b) => {
    const s = pay.get(b.id) ?? { totalTwd: 0, paidTwd: 0, dueTwd: 0 };
    return {
      id: b.id,
      agent: b.supplierRef?.name ?? b.supplier ?? b.name,
      need2: (b.notes ?? "").includes("需二補"),
      ship: b.costs.filter((c) => c.kind === "TW_DOMESTIC_SHIPPING" && c.currency === "TWD").reduce((a, c) => a + c.amount, 0),
      extra2: b.costs.filter((c) => c.note === "二補").reduce((a, c) => a + c.amount, 0),
      total: s.totalTwd,
      paid: s.paidTwd,
      // 「留 20 走賣貨便」：剩下的走賣貨便結帳，不算欠代購
      keep: Math.min([...(b.notes ?? "").matchAll(/留 (\d+) 走賣貨便/g)].reduce((a, m) => a + Number(m[1]), 0), Math.max(0, s.totalTwd - s.paidTwd)),
      items: b.items
        .filter((i) => i.qty - i.cancelledQty > 0)
        .map((i) => ({ id: i.id, productId: i.product.id, name: i.product.name, qty: i.qty - i.cancelledQty, price: i.actualUnitCost ?? i.estUnitCost, ...markOf(i.id) })),
      // 沒買到（砍掉）的
      cut: b.items.filter((i) => i.cancelledQty > 0).map((i) => ({ id: i.id, name: i.product.name, qty: i.cancelledQty })),
    };
  });
  // 每個角色：買了、上架、已賣、手上（在庫）、還沒到
  const pids = [...new Set(rows.flatMap((r) => r.items.map((i) => i.productId)))];
  // 庫存數字跟「庫存」頁同一套：現有＋一定到－客人訂（不一定到的不算）
  const { stockLeft } = await import("./stock-left");
  const stock = pids.length ? (await stockLeft(t, pids, input.owner)).byProduct : new Map();
  const per = new Map<string, { name: string; bought: number; koca: number; myship: number; sold: number }>();
  for (const r of rows)
    for (const i of r.items) {
      const x = per.get(i.productId) ?? { name: i.name, bought: 0, koca: 0, myship: 0, sold: 0 };
      x.bought += i.qty;
      x.koca += i.koca;
      x.myship += i.myship;
      x.sold += i.sold;
      per.set(i.productId, x);
    }
  // 已賣：APP 裡賣掉的（客人訂單、現貨出售）也算，不只採購帳上標的 ✅
  const sales = pids.length
    ? await t.orderItem.findMany({ where: { productId: { in: pids }, order: { cancelledAt: null, confirmation: "CONFIRMED" }, ...(input.owner ? { ownerKey: input.owner } : {}) }, select: { productId: true, qty: true, cancelledQtyCache: true, order: { select: { salesChannel: true } } } })
    : [];
  const soldAll = new Map<string, number>();
  // 在哪個平台賣的（沒填平台的算「其他」）
  const soldBy = new Map<string, Record<string, number>>();
  for (const o of sales) {
    const q = Math.max(0, o.qty - o.cancelledQtyCache);
    if (!q) continue;
    soldAll.set(o.productId, (soldAll.get(o.productId) ?? 0) + q);
    const m = soldBy.get(o.productId) ?? {};
    const ch = o.order.salesChannel?.trim() || "其他";
    m[ch] = (m[ch] ?? 0) + q;
    soldBy.set(o.productId, m);
  }
  const chars = [...per.entries()].map(([id, x]) => {
    const st = stock.get(id) as { s: { onHand: number; incoming: number; openDemand: number }; unsure: number; left: number } | undefined;
    const sold = Math.max(x.sold, soldAll.get(id) ?? 0);
    const onHand = st?.s.onHand ?? 0;
    const unsure = st?.unsure ?? 0;
    return {
      productId: id,
      ...x,
      sold, // 已賣（含還沒給客人的）
      soldBy: soldBy.get(id) ?? {}, // 在哪個平台賣的
      onHand, // 現有
      sure: Math.max(0, (st?.s.incoming ?? 0) - unsure), // 一定到
      unsure, // 不一定到
      demand: st?.s.openDemand ?? 0, // 客人訂（已賣還沒給的）
      incoming: st?.s.incoming ?? 0,
      left: st?.left ?? 0, // 庫存（跟庫存頁一樣）
    };
  });
  const totals = {
    total: rows.reduce((a, r) => a + r.total, 0),
    paid: rows.reduce((a, r) => a + r.paid, 0),
    due: rows.reduce((a, r) => a + Math.max(0, r.total - r.paid - r.keep), 0),
    dueAgents: rows.filter((r) => r.total - r.paid - r.keep > 0).map((r) => r.agent),
    keep: rows.reduce((a, r) => a + r.keep, 0),
    overAgents: rows.filter((r) => r.paid - r.total > 0).map((r) => r.agent),
    ship: rows.reduce((a, r) => a + r.ship, 0),
    shipCount: rows.filter((r) => r.ship > 0).length,
  };
  return { rows, chars, totals };
}

// ── 記帳寫法（設定裡可以改） ──
const RULES_KEY = "ledger:rules";
const RULE_KEYS = Object.keys(DEFAULT_RULES) as (keyof LedgerRules)[];

export async function getLedgerRules(t: Tx): Promise<LedgerRules> {
  const r = await t.appSetting.findUnique({ where: { key: RULES_KEY } });
  if (!r) return DEFAULT_RULES;
  try {
    const v = JSON.parse(r.value) as Partial<LedgerRules>;
    return Object.fromEntries(RULE_KEYS.map((k) => [k, Array.isArray(v[k]) && v[k]!.length ? v[k]! : DEFAULT_RULES[k]])) as LedgerRules;
  } catch {
    return DEFAULT_RULES;
  }
}

const RULE_LABEL: Record<keyof LedgerRules, string> = { koca: "KOCA 上架的符號", myship: "賣貨便上架的符號", sold: "已賣掉的符號", paid: "已轉的說法", ship: "運費的說法", cut: "沒買到的說法", refund: "退款的說法" };

/** 存記帳寫法：null＝回到預設。每一種至少一個；不能有數字、空白、*；符號不能重複用在兩種 */
export async function setLedgerRules(t: Tx, actor: Actor, rules: LedgerRules | null) {
  if (!rules) {
    await t.appSetting.deleteMany({ where: { key: RULES_KEY } });
    await audit(t, actor, "ledger.rules.reset", "AppSetting", RULES_KEY, {});
    return DEFAULT_RULES;
  }
  const clean = Object.fromEntries(RULE_KEYS.map((k) => [k, [...new Set((rules[k] ?? []).map((x) => x.trim()).filter(Boolean))]])) as LedgerRules;
  const seen = new Map<string, keyof LedgerRules>();
  for (const k of RULE_KEYS) {
    if (!clean[k].length) throw new BizError(`「${RULE_LABEL[k]}」至少要留一個`);
    if (clean[k].length > 20) throw new BizError(`「${RULE_LABEL[k]}」最多 20 個`);
    for (const x of clean[k]) {
      if (x.length > 10) throw new BizError(`「${x}」太長了（最多 10 個字）`);
      if (/[\d\s*＊+＋、,，]/.test(x)) throw new BizError(`「${x}」不能有數字、空白、*、+、頓號`);
      const prev = seen.get(x);
      if (prev && prev !== k) throw new BizError(`「${x}」同時出現在「${RULE_LABEL[prev]}」和「${RULE_LABEL[k]}」`);
      seen.set(x, k);
    }
  }
  await t.appSetting.upsert({ where: { key: RULES_KEY }, create: { key: RULES_KEY, value: JSON.stringify(clean) }, update: { value: JSON.stringify(clean) } });
  await audit(t, actor, "ledger.rules.set", "AppSetting", RULES_KEY, clean);
  return clean;
}

// ── 沒買到（砍單）、代購退款 ──

type CutHit = { batchItemId: string; batchId: string; agent: string; name: string; qty: number; categoryId: string | null };

/** 找這個人跟這個代購買的、這個角色還沒砍的那一項（最近的先） */
async function findCutItem(t: Tx, owner: string | null, agent: string, text: string, categoryId: string | null): Promise<{ hit: CutHit | null; candidates: string[] }> {
  const ak = normalizeKey(agent);
  const bs = await t.purchaseBatch.findMany({
    where: { status: { not: "CANCELLED" }, ...(owner ? { orderedById: owner } : {}), ...(categoryId ? { categoryId } : {}) },
    orderBy: { createdAt: "desc" },
    select: { id: true, categoryId: true, supplier: true, supplierRef: { select: { name: true } }, items: { select: { id: true, qty: true, cancelledQty: true, product: { select: { id: true, name: true, aliases: { select: { normalized: true } } } } } } },
  });
  const mine = bs.filter((b) => normalizeKey(b.supplierRef?.name ?? b.supplier ?? "") === ak);
  const k = normalizeKey(text);
  const names = new Set<string>();
  const exact: CutHit[] = [];
  const near: CutHit[] = [];
  for (const b of mine)
    for (const i of b.items) {
      if (i.qty - i.cancelledQty <= 0) continue;
      names.add(i.product.name);
      const keys = [normalizeKey(i.product.name), ...i.product.aliases.map((a) => a.normalized)];
      const h = { batchItemId: i.id, batchId: b.id, agent: b.supplierRef?.name ?? b.supplier ?? agent, name: i.product.name, qty: i.qty - i.cancelledQty, categoryId: b.categoryId };
      if (keys.includes(k)) exact.push(h);
      else if (k.length >= 2 && keys.some((x) => x.includes(k))) near.push(h);
    }
  const pick = exact.length ? exact : near;
  const products = [...new Set(pick.map((h) => h.name))];
  // 「兔兔」同時對到「鎌倉大佛 兔兔」「繡球花頭 兔兔」：不猜，請寫清楚
  if (products.length > 1) throw new BizError(`「${text}」對到好幾個：${products.join("、")}，請寫清楚是哪一個（例：大佛${text}）`);
  return { hit: pick[0] ?? null, candidates: pick.length ? [] : mine.length ? [...names] : [] };
}

/** 沒買到：砍掉這一項 qty 隻（上架、已賣多出來的一起取消）；回傳給復原用的資料 */
export async function cutLedger(t: Tx, actor: Actor, input: { owner: string | null; agent: string; items: { text: string; qty: number | null }[]; categoryId?: string | null }) {
  const done: { batchItemId: string; batchId: string; name: string; qty: number; categoryId: string | null }[] = [];
  for (const it of input.items) {
    const { hit, candidates } = await findCutItem(t, input.owner, input.agent, it.text, input.categoryId ?? null);
    if (!hit) {
      if (!candidates.length) throw new BizError(`找不到跟「${input.agent}」買的紀錄`);
      throw new BizError(`「${input.agent}」那邊沒有「${it.text}」（有：${candidates.slice(0, 8).join("、")}）`);
    }
    const q = Math.min(it.qty ?? hit.qty, hit.qty);
    await cutItem(t, actor, input.owner, hit.batchItemId, q);
    done.push({ batchItemId: hit.batchItemId, batchId: hit.batchId, name: hit.name, qty: q, categoryId: hit.categoryId });
  }
  const batchIds = [...new Set(done.map((d) => d.batchId))];
  return { done, money: await agentMoney(t, batchIds) };
}

/** 砍掉一項 qty 隻；上架、已賣比剩下的多，多的取消 */
export async function cutItem(t: Tx, actor: Actor, owner: string | null, batchItemId: string, qty: number) {
  const bi = await t.purchaseBatchItem.findUnique({ where: { id: batchItemId }, select: { qty: true, cancelledQty: true, productId: true, categoryId: true, batch: { select: { categoryId: true, orderedById: true } } } });
  if (!bi) throw new BizError("找不到這一項");
  if (owner && bi.batch.orderedById !== owner) throw new BizError("這不是你的採購");
  const active = bi.qty - bi.cancelledQty;
  await cancelBatchItem(t, actor, batchItemId, { qty, reason: "AGENT_CANCEL", note: LEDGER_TAG });
  const marks = await t.orderItem.findMany({ where: { notes: itemNote(batchItemId), order: { cancelledAt: null } }, select: { qty: true, cancelledQtyCache: true } });
  const over = marks.reduce((a, m) => a + m.qty - m.cancelledQtyCache, 0) - (active - qty);
  if (over > 0) await setStatus(t, actor, { owner, batchItemId, productId: bi.productId, qty: over, to: "hand", price: null, categoryId: bi.categoryId ?? bi.batch.categoryId });
}

export async function uncutLedger(t: Tx, actor: Actor, done: { batchItemId: string; qty: number }[]) {
  for (const d of done) await restoreCancelled(t, actor, d.batchItemId, d.qty);
}

/** 這幾團合起來：應付、已轉、還要轉／代購要退 */
async function agentMoney(t: Tx, batchIds: string[]) {
  const pay = await batchPaySummary(t, batchIds);
  let total = 0;
  let paid = 0;
  for (const id of batchIds) {
    const p = pay.get(id);
    if (!p) continue;
    total += p.totalTwd;
    paid += p.paidTwd;
  }
  return { total, paid, due: Math.max(0, total - paid), owed: Math.max(0, paid - total) };
}

type JpCost = { batchId: string; amount: number; currency: string; method: string; note: string | null };
/** 日本境內運費改成 N（「星願 和服 境內運50」）：這個代購在這系列原本的境內運費換掉；沒有就加在最近那團 */
export async function setJpShip(t: Tx, actor: Actor, input: { owner: string | null; agent: string; categoryId: string | null; amount: number }) {
  const ak = normalizeKey(input.agent);
  const bs = (
    await t.purchaseBatch.findMany({
      where: { status: { not: "CANCELLED" }, ...(input.owner ? { orderedById: input.owner } : {}), ...(input.categoryId ? { categoryId: input.categoryId } : {}) },
      orderBy: { createdAt: "desc" },
      select: { id: true, categoryId: true, supplier: true, supplierRef: { select: { name: true } }, costs: { select: { id: true, kind: true, amount: true, currency: true, method: true, note: true } } },
    })
  ).filter((b) => normalizeKey(b.supplierRef?.name ?? b.supplier ?? "") === ak);
  if (!bs.length) throw new BizError(`找不到跟「${input.agent}」買的紀錄`);
  const cats = new Set(bs.map((b) => b.categoryId));
  if (!input.categoryId && cats.size > 1) throw new BizError(`「${input.agent}」有好幾個系列，請在前面寫系列，例：和服 ${input.agent} 境內運${input.amount}`);
  const old = bs.flatMap((b) => b.costs.filter((c) => c.kind === "JP_DOMESTIC_SHIPPING").map((c) => ({ ...c, batchId: b.id })));
  const batchId = old[0]?.batchId ?? bs[0].id;
  const removed: JpCost[] = [];
  for (const c of old) {
    removed.push({ batchId: c.batchId, amount: c.amount, currency: c.currency, method: c.method, note: c.note });
    await deleteBatchCost(t, actor, c.id);
  }
  const added = input.amount > 0 ? await addBatchCost(t, actor, { batchId, kind: "JP_DOMESTIC_SHIPPING", currency: "TWD", amount: input.amount, method: "BY_QTY", note: "日本境內運費平攤" }) : null;
  const ids = bs.map((b) => b.id);
  const costs = await t.batchCost.findMany({ where: { batchId: { in: ids } }, select: { kind: true, amount: true, currency: true } });
  return { before: removed.reduce((a, c) => a + c.amount, 0), removed, addedId: (added as { id: string } | null)?.id ?? null, batchIds: ids, costs, money: await agentMoney(t, ids) };
}

export async function undoJpShip(t: Tx, actor: Actor, input: { addedId: string | null; removed: JpCost[] }) {
  if (input.addedId) await deleteBatchCost(t, actor, input.addedId);
  for (const c of input.removed) await addBatchCost(t, actor, { batchId: c.batchId, kind: "JP_DOMESTIC_SHIPPING", currency: c.currency as "TWD" | "JPY", amount: c.amount, method: c.method as "BY_QTY", note: c.note });
}

/** 代購退款：記在這個人跟這個代購「多轉了」的團上（最近的先）；退得比多轉的多就擋下來 */
export async function refundLedger(t: Tx, actor: Actor, input: { owner: string | null; agent: string; amount: number; categoryId?: string | null }) {
  if (!Number.isInteger(input.amount) || input.amount <= 0) throw new BizError("退款金額要是正整數");
  const ak = normalizeKey(input.agent);
  const bs = await t.purchaseBatch.findMany({
    where: { status: { not: "CANCELLED" }, ...(input.owner ? { orderedById: input.owner } : {}), ...(input.categoryId ? { categoryId: input.categoryId } : {}) },
    orderBy: { createdAt: "desc" },
    select: { id: true, supplier: true, supplierRef: { select: { name: true } } },
  });
  const mine = bs.filter((b) => normalizeKey(b.supplierRef?.name ?? b.supplier ?? "") === ak);
  if (!mine.length) throw new BizError(`找不到跟「${input.agent}」買的紀錄`);
  const pay = await batchPaySummary(t, mine.map((b) => b.id));
  const owedAll = mine.reduce((a, b) => a + Math.max(0, (pay.get(b.id)?.paidTwd ?? 0) - (pay.get(b.id)?.totalTwd ?? 0)), 0);
  if (input.amount > owedAll) throw new BizError(owedAll > 0 ? `「${input.agent}」只需要退 NT$${owedAll.toLocaleString("en-US")}，跟你打的 ${input.amount.toLocaleString("en-US")} 對不起來` : `「${input.agent}」目前沒有要退的錢`);
  let left = input.amount;
  const parts: { batchId: string; amount: number }[] = [];
  for (const b of mine) {
    const p = pay.get(b.id)!;
    const owed = p.paidTwd - p.totalTwd;
    if (owed <= 0 || left <= 0) continue;
    const a = Math.min(owed, left);
    await recordRefund(t, actor, b.id, a);
    parts.push({ batchId: b.id, amount: a });
    left -= a;
  }
  return { parts, agent: mine[0].supplierRef?.name ?? mine[0].supplier ?? input.agent, money: await agentMoney(t, mine.map((b) => b.id)) };
}

export async function unrefundLedger(t: Tx, actor: Actor, parts: { batchId: string; amount: number }[]) {
  for (const p of parts) {
    const b = await t.purchaseBatch.findUnique({ where: { id: p.batchId }, select: { refundedTwd: true } });
    if (!b) continue;
    await t.purchaseBatch.update({ where: { id: p.batchId }, data: { refundedTwd: Math.max(0, b.refundedTwd - p.amount) } });
    await audit(t, actor, "batch.refund.undo", "PurchaseBatch", p.batchId, { amount: p.amount });
  }
}

/**
 * 跟代購對完：砍掉沒買到的、其餘的匯款、留一點走賣貨便
 * 例：「YUANS 大佛兔兔+栗子全砍，其餘已匯款，留20賣貨便」
 */
export async function settleLedger(
  t: Tx,
  actor: Actor,
  input: { owner: string | null; agent: string; categoryId: string | null; cuts: { text: string; qty: number | null }[]; payRest: boolean; payAmount: number | null; reserve: number; reserveNote: string | null; confirm?: boolean; extra2?: number; idemKey: string },
) {
  // 改之前每一項「對單買到幾件」：復原時改回去
  const ak0 = normalizeKey(input.agent);
  const snapItems = (await t.purchaseBatchItem.findMany({
    where: { batch: { status: { not: "CANCELLED" }, ...(input.owner ? { orderedById: input.owner } : {}), ...(input.categoryId ? { categoryId: input.categoryId } : {}) } },
    select: { id: true, confirmedQty: true, batch: { select: { supplier: true, supplierRef: { select: { name: true } } } } },
  })).filter((i) => normalizeKey(i.batch.supplierRef?.name ?? i.batch.supplier ?? "") === ak0);
  const done = input.cuts.length ? (await cutLedger(t, actor, { owner: input.owner, agent: input.agent, items: input.cuts, categoryId: input.categoryId })).done : [];
  const ak = normalizeKey(input.agent);
  const bs = (
    await t.purchaseBatch.findMany({
      where: { status: { not: "CANCELLED" }, ...(input.owner ? { orderedById: input.owner } : {}), ...(input.categoryId ? { categoryId: input.categoryId } : {}) },
      orderBy: { createdAt: "asc" },
      select: { id: true, notes: true, categoryId: true, supplier: true, supplierRef: { select: { name: true } } },
    })
  ).filter((b) => normalizeKey(b.supplierRef?.name ?? b.supplier ?? "") === ak);
  if (!bs.length) throw new BizError(`找不到跟「${input.agent}」買的紀錄`);
  // 有砍的團優先；沒砍就算這個代購在這系列的全部團
  const ids = done.length ? [...new Set(done.map((d) => d.batchId))] : bs.map((b) => b.id);
  // 對完了：除了砍掉的，其他都算買到（一定到），不用再去對單
  const confirmed = snapItems.map((i) => ({ id: i.id, from: i.confirmedQty }));
  for (const i of await t.purchaseBatchItem.findMany({ where: { batchId: { in: ids } }, select: { id: true, qty: true, cancelledQty: true, confirmedQty: true } })) {
    const want = Math.max(0, i.qty - i.cancelledQty);
    if ((input.confirm ?? true) && i.confirmedQty < want) await t.purchaseBatchItem.update({ where: { id: i.id }, data: { confirmedQty: want } });
  }
  const before = await agentMoney(t, ids);
  const payIds: string[] = [];
  // 二補：加到「需二補」的那一團（沒有就最後一團），標成二補已記
  const costIds: string[] = [];
  let before2 = before;
  if ((input.extra2 ?? 0) > 0) {
    const notes = await t.purchaseBatch.findMany({ where: { id: { in: ids } }, select: { id: true, notes: true }, orderBy: { createdAt: "asc" } });
    const target = notes.find((b) => (b.notes ?? "").includes("需二補")) ?? notes[notes.length - 1];
    const c = await addBatchCost(t, actor, { batchId: target.id, kind: "OTHER", currency: "TWD", amount: input.extra2!, method: "BY_QTY", note: "二補" });
    costIds.push((c as { id: string }).id);
    await t.purchaseBatch.update({ where: { id: target.id }, data: { notes: (target.notes ?? "").replace(/需二補/g, "二補已記") } });
    before2 = await agentMoney(t, ids);
  }
  const amount = Math.max(0, input.payAmount ?? (input.payRest ? before2.due - input.reserve : 0));
  if (amount > 0) {
    const pay = await batchPaySummary(t, ids);
    let left = amount;
    for (const id of ids) {
      const due = pay.get(id)?.dueTwd ?? 0;
      if (left <= 0) break;
      const a = id === ids[ids.length - 1] ? left : Math.min(left, due);
      if (a <= 0) continue;
      const p = await addSupplierPayment(t, actor, { batchId: id, paidById: input.owner, paidAt: new Date(), amount: a, currency: "TWD", note: `${LEDGER_TAG}：其餘匯款`, dedupeKey: `settle:${input.idemKey}:${id}` });
      payIds.push(p.payment.id);
      left -= a;
    }
  }
  if (input.reserve > 0 && input.reserveNote) {
    const b = bs.find((x) => x.id === ids[ids.length - 1]);
    if (b) await t.purchaseBatch.update({ where: { id: b.id }, data: { notes: [b.notes, `留 ${input.reserve} 走${input.reserveNote}`].filter(Boolean).join("\n") } });
  }
  // 「已付清3165 尾款65賣貨便」：付完以後還要再付 65 走賣貨便 → 不夠的記成賣貨便運費
  if (input.reserve > 0 && input.payAmount != null) {
    const mid = await agentMoney(t, ids);
    const extra = input.reserve - mid.due;
    if (extra > 0) {
      const c = await addBatchCost(t, actor, { batchId: ids[ids.length - 1], kind: "TW_DOMESTIC_SHIPPING", currency: "TWD", amount: extra, method: "BY_QTY", note: input.reserveNote ?? "賣貨便" });
      costIds.push((c as { id: string }).id);
    }
  }
  const after = await agentMoney(t, ids);
  // 已買到（砍完剩下的）
  const items = await t.purchaseBatchItem.findMany({ where: { batchId: { in: ids } }, orderBy: { createdAt: "asc" }, select: { qty: true, cancelledQty: true, estUnitCost: true, actualUnitCost: true, product: { select: { name: true } } } });
  const bought = items.filter((i) => i.qty - i.cancelledQty > 0).map((i) => ({ name: i.product.name, qty: i.qty - i.cancelledQty, price: i.actualUnitCost ?? i.estUnitCost }));
  const catIds = [...new Set(bs.filter((b) => ids.includes(b.id)).map((b) => b.categoryId).filter((x): x is string => !!x))];
  return { catIds, done, bought, confirmed, costIds, paid: amount > 0 ? amount : 0, payIds, money: after, categoryId: bs[0].categoryId, agent: bs[0].supplierRef?.name ?? bs[0].supplier ?? input.agent };
}

export async function unsettleLedger(t: Tx, actor: Actor, input: { done: { batchItemId: string; qty: number }[]; payIds: string[]; confirmed?: { id: string; from: number }[]; costIds?: string[] }) {
  const { voidSupplierPayment } = await import("./supplier-payments");
  const { deleteBatchCost } = await import("./purchase");
  for (const id of input.costIds ?? []) {
    const c = await t.batchCost.findUnique({ where: { id }, select: { batchId: true, note: true } });
    await deleteBatchCost(t, actor, id);
    // 復原二補：改回「需二補」
    if (c?.note === "二補") {
      const b = await t.purchaseBatch.findUnique({ where: { id: c.batchId }, select: { notes: true } });
      if (b?.notes?.includes("二補已記")) await t.purchaseBatch.update({ where: { id: c.batchId }, data: { notes: b.notes.replace(/二補已記/g, "需二補") } });
    }
  }
  for (const id of input.payIds) await voidSupplierPayment(t, actor, id, "採購帳復原");
  await uncutLedger(t, actor, input.done);
  // 改回原本對單的狀態（恢復砍單會把加回來的算買到，這裡一起改回去）
  for (const c of input.confirmed ?? []) await t.purchaseBatchItem.update({ where: { id: c.id }, data: { confirmedQty: c.from } });
}

// ── 不分代購，直接說哪幾隻賣掉／上架：「大佛兔兔*2+繡球花兔兔*1 koca賣出」 ──

/** 「繡球花兔兔」也對得到「繡球花頭 兔兔」：字照順序都有出現 */
const subseq = (q: string, k: string) => {
  let i = 0;
  for (const ch of k) if (ch === q[i]) i++;
  return i === q.length;
};

type MarkSnap = { batchItemId: string; productId: string; categoryId: string | null; koca: number; myship: number; sold: number };

export async function markLedger(
  t: Tx,
  actor: Actor,
  input: { owner: string | null; categoryId: string | null; items: { text: string; qty: number }[]; to: Status; channel: Channel | null; price: number | null },
) {
  const bs = await t.purchaseBatch.findMany({
    where: { status: { not: "CANCELLED" }, ...(input.owner ? { orderedById: input.owner } : {}), ...(input.categoryId ? { categoryId: input.categoryId } : {}) },
    orderBy: { createdAt: "asc" },
    select: { categoryId: true, category: { select: { name: true } }, items: { orderBy: { createdAt: "asc" }, select: { id: true, qty: true, cancelledQty: true, productId: true, product: { select: { name: true, aliases: { select: { normalized: true } } } } } } },
  });
  const rows = bs.flatMap((b) =>
    b.items
      .filter((i) => i.qty - i.cancelledQty > 0)
      .map((i) => ({ ...i, categoryId: b.categoryId, catName: b.category?.name ?? "", active: i.qty - i.cancelledQty, keys: [normalizeKey(i.product.name), ...i.product.aliases.map((a) => a.normalized)], bag: normalizeKey(`${b.category?.name ?? ""}${i.product.name}`) })),
  );
  const marksOf = async (ids: string[]) => {
    const ms = ids.length ? await t.orderItem.findMany({ where: { notes: { in: ids.map(itemNote) }, order: { cancelledAt: null } }, select: { notes: true, qty: true, cancelledQtyCache: true, order: { select: { confirmation: true, salesChannel: true } } } }) : [];
    const out = new Map<string, { koca: number; myship: number; sold: number }>();
    for (const id of ids) out.set(id, { koca: 0, myship: 0, sold: 0 });
    for (const m of ms) {
      const id = m.notes!.slice("ledger:".length);
      const v = out.get(id)!;
      const q = m.qty - m.cancelledQtyCache;
      if (q <= 0) continue;
      if (m.order.confirmation !== "PENDING") v.sold += q;
      else if (channelOf(m.order.salesChannel) === "賣貨便") v.myship += q;
      else v.koca += q;
    }
    return out;
  };
  const marks = await marksOf(rows.map((r) => r.id));
  const snaps: MarkSnap[] = [];
  const done: { name: string; qty: number; productId: string; categoryId: string | null }[] = [];
  const target: Channel = input.channel ?? (input.to === "myship" ? "賣貨便" : "KOCA");
  for (const it of input.items) {
    const k = normalizeKey(it.text);
    if (!k) continue;
    // 「鎌倉吉伊大佛」：字順序亂、前面加系列名也可以（打的字都在「系列＋角色名」裡，角色名的字也都有打到）
    const bagHit = (r: (typeof rows)[number]) => k.length >= 3 && [...k].every((ch) => r.bag.includes(ch)) && [...normalizeKey(r.product.name)].every((ch) => k.includes(ch));
    const tiers = [rows.filter((r) => r.keys.includes(k)), rows.filter((r) => k.length >= 2 && r.keys.some((x) => x.includes(k))), rows.filter((r) => k.length >= 2 && r.keys.some((x) => subseq(k, x))), rows.filter(bagHit)];
    const hits = tiers.find((x) => x.length) ?? [];
    const pids = [...new Set(hits.map((h) => h.productId))];
    const names = [...new Set(hits.map((h) => h.product.name))];
    if (!hits.length) throw new BizError(`找不到「${it.text}」`);
    if (pids.length > 1) {
      // 同名的在不同系列：寫出系列，請加系列名稱
      const label = pids.map((id) => {
        const h = hits.find((x) => x.productId === id)!;
        return names.length > 1 ? h.product.name : `${h.catName} 的 ${h.product.name}`;
      });
      throw new BizError(`「${it.text}」對到好幾個：${[...new Set(label)].join("、")}，請寫清楚是哪一個${names.length > 1 ? "" : "（第一行寫系列名稱）"}`);
    }
    // 這個角色的每一團：能改幾隻（賣出：先從上架在這個平台的開始）
    const can = (r: (typeof hits)[number]) => {
      const m = marks.get(r.id)!;
      if (input.to === "hand") return m.koca + m.myship + m.sold;
      if (input.to === "sold") return r.active - m.sold;
      return r.active - m.sold - (input.to === "koca" ? m.koca : m.myship);
    };
    const order = [...hits].sort((a, b) => {
      if (input.to !== "sold") return 0;
      const la = target === "賣貨便" ? marks.get(a.id)!.myship : marks.get(a.id)!.koca;
      const lb = target === "賣貨便" ? marks.get(b.id)!.myship : marks.get(b.id)!.koca;
      return lb - la;
    });
    const total = order.reduce((a, r) => a + can(r), 0);
    if (total < it.qty) throw new BizError(`「${names[0]}」只能改 ${total} 隻（你寫 ${it.qty} 隻）`);
    let left = it.qty;
    for (const r of order) {
      if (left <= 0) break;
      const q = Math.min(left, can(r));
      if (q <= 0) continue;
      const m = marks.get(r.id)!;
      if (!snaps.some((s) => s.batchItemId === r.id)) snaps.push({ batchItemId: r.id, productId: r.productId, categoryId: r.categoryId, ...m });
      await setStatus(t, actor, { owner: input.owner, batchItemId: r.id, productId: r.productId, qty: q, to: input.to, price: input.price, categoryId: r.categoryId, channel: input.to === "sold" ? (input.channel ?? null) : null });
      left -= q;
    }
    done.push({ name: names[0], qty: it.qty, productId: hits[0].productId, categoryId: hits[0].categoryId });
  }
  // 沒指定系列時：用對到的那隻的系列
  return { done, snaps, categoryId: input.categoryId ?? done[0]?.categoryId ?? null };
}

/** 復原：改回原本的上架／已賣數量（只動多出來、少掉的，原本就賣掉的不碰） */
export async function unmarkLedger(t: Tx, actor: Actor, owner: string | null, snaps: MarkSnap[]) {
  for (const s of snaps) {
    const rows = await t.orderItem.findMany({
      where: { notes: itemNote(s.batchItemId), order: { cancelledAt: null } },
      select: { id: true, qty: true, cancelledQtyCache: true, shippedQtyCache: true, order: { select: { confirmation: true, salesChannel: true, updatedAt: true } } },
      orderBy: { order: { updatedAt: "desc" } },
    });
    const live = (r: (typeof rows)[number]) => Math.max(0, r.qty - r.cancelledQtyCache - r.shippedQtyCache);
    const kind = (r: (typeof rows)[number]) => (r.order.confirmation !== "PENDING" ? "sold" : channelOf(r.order.salesChannel) === "賣貨便" ? "myship" : "koca");
    const cut = async (k: "sold" | "koca" | "myship", n: number) => {
      let left = n;
      for (const r of rows.filter((x) => kind(x) === k)) {
        if (left <= 0) break;
        const q = Math.min(left, live(r));
        if (q <= 0) continue;
        await cancelItemQty(t, actor, { orderItemId: r.id, qty: q, reason: "採購帳復原", silent: true });
        left -= q;
      }
    };
    const now = { koca: 0, myship: 0, sold: 0 };
    for (const r of rows) now[kind(r)] += live(r);
    for (const k of ["sold", "koca", "myship"] as const) if (now[k] > s[k]) await cut(k, now[k] - s[k]);
    for (const k of ["koca", "myship"] as const) if (now[k] < s[k]) await setStatus(t, actor, { owner, batchItemId: s.batchItemId, productId: s.productId, qty: s[k] - now[k], to: k, price: null, categoryId: s.categoryId });
  }
}

// ── 整個系列：全部到貨、付款完成 ──

/**
 * 「寶寶一番賞已全部到貨 付款完成」：這個人在這系列的每一團
 * - arrived：還沒收到的全部收貨入庫
 * - paid：每一團還要轉的都記一筆匯款；沒被砍的都算買到（一定到）
 */
export async function seriesDone(t: Tx, actor: Actor, input: { owner: string; categoryId: string; arrived: boolean; paid: boolean; idemKey: string }) {
  const bs = await t.purchaseBatch.findMany({
    where: { status: { not: "CANCELLED" }, orderedById: input.owner, categoryId: input.categoryId },
    orderBy: { createdAt: "asc" },
    select: { id: true, supplier: true, supplierRef: { select: { name: true } }, items: { select: { id: true, qty: true, cancelledQty: true, confirmedQty: true } } },
  });
  if (!bs.length) throw new BizError("這個系列沒有你的採購");
  const ids = bs.map((b) => b.id);
  const confirmed = bs.flatMap((b) => b.items.map((i) => ({ id: i.id, from: i.confirmedQty })));
  const payIds: string[] = [];
  const paidTo: { agent: string; amount: number }[] = [];
  const received: { batchId: string; recordId: string }[] = [];
  let receivedQty = 0;
  if (input.paid || input.arrived) {
    // 付清或到貨：沒被砍的都算買到
    for (const b of bs) for (const i of b.items) if (i.confirmedQty < i.qty - i.cancelledQty) await t.purchaseBatchItem.update({ where: { id: i.id }, data: { confirmedQty: i.qty - i.cancelledQty } });
  }
  if (input.paid) {
    const pay = await batchPaySummary(t, ids);
    for (const b of bs) {
      const due = pay.get(b.id)?.dueTwd ?? 0;
      if (due <= 0) continue;
      const p = await addSupplierPayment(t, actor, { batchId: b.id, paidById: input.owner, paidAt: new Date(), amount: due, currency: "TWD", note: `${LEDGER_TAG}：付款完成`, dedupeKey: `seriesdone:${input.idemKey}:${b.id}` });
      payIds.push(p.payment.id);
      paidTo.push({ agent: b.supplierRef?.name ?? b.supplier ?? "代購", amount: due });
    }
  }
  if (input.arrived) {
    const { receiveAll } = await import("./receiving");
    for (const b of bs) {
      const key = `seriesdone:${input.idemKey}:${b.id}`;
      const r = await receiveAll(t, actor, b.id, { receivedById: input.owner, dedupeKey: key });
      receivedQty += r.received;
      const rec = await t.receivingRecord.findUnique({ where: { dedupeKey: key }, select: { id: true } });
      if (rec && r.received) received.push({ batchId: b.id, recordId: rec.id });
    }
  }
  return { paidTo, payIds, received, receivedQty, confirmed, money: await agentMoney(t, ids) };
}

export async function undoSeriesDone(t: Tx, actor: Actor, input: { payIds: string[]; received: { batchId: string; recordId: string }[]; confirmed: { id: string; from: number }[] }) {
  const { voidSupplierPayment } = await import("./supplier-payments");
  const { undoReceiving } = await import("./receiving");
  for (const r of input.received) await undoReceiving(t, actor, { batchId: r.batchId, recordId: r.recordId });
  for (const id of input.payIds) await voidSupplierPayment(t, actor, id, "採購帳復原");
  for (const c of input.confirmed) await t.purchaseBatchItem.update({ where: { id: c.id }, data: { confirmedQty: c.from } });
}

// ── 代購名稱：沒打全名也找得到；選過一次就記住（「星願」→「星願日本代購」） ──
const AGENT_ALIAS = "ledger:agentalias";

export class AgentAsk extends Error {
  constructor(
    public typed: string,
    public candidates: string[],
    public allowNew: boolean,
  ) {
    super(`「${typed}」是哪個代購？`);
  }
}

async function agentAliasMap(t: Tx): Promise<Record<string, string>> {
  const r = await t.appSetting.findUnique({ where: { key: AGENT_ALIAS } });
  try {
    return r ? (JSON.parse(r.value) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export async function saveAgentAlias(t: Tx, actor: Actor, typed: string, name: string) {
  const m = await agentAliasMap(t);
  m[normalizeKey(typed)] = name;
  await t.appSetting.upsert({ where: { key: AGENT_ALIAS }, create: { key: AGENT_ALIAS, value: JSON.stringify(m) }, update: { value: JSON.stringify(m) } });
  await audit(t, actor, "ledger.agent.alias", "AppSetting", AGENT_ALIAS, { typed, name });
}

/** 只用全名、記住的簡稱對；對不到回 null（APP 預覽用，不問） */
export async function agentExact(t: Tx, typed: string): Promise<string | null> {
  const k = normalizeKey(typed);
  if (!k) return null;
  const sup = (await t.supplier.findMany({ select: { name: true } })).filter((s) => !junkAgent(s.name));
  const hit = sup.find((s) => normalizeKey(s.name) === k);
  if (hit) return hit.name;
  const alias = (await agentAliasMap(t))[k];
  return alias && sup.some((s) => s.name === alias) ? alias : null;
}

/**
 * 打的代購名稱 → 全名。全名或記住的簡稱：直接用；
 * 有像的（名稱裡有這幾個字、或很像）：丟 AgentAsk 讓機器人問「是不是這個」；
 * 都沒有：allowNew＝先問「是新的代購嗎？」（按「是」才建立，放進 newAgents 再跑一次），否則說找不到
 */
export async function agentOf(t: Tx, typed: string, opts: { owner: string | null; allowNew?: boolean; newAgents?: string[] }) {
  const exact = await agentExact(t, typed);
  if (exact) return exact;
  const k = normalizeKey(typed);
  if (opts.newAgents?.some((x) => normalizeKey(x) === k)) return typed;
  const mine = opts.owner ? await t.purchaseBatch.findMany({ where: { orderedById: opts.owner }, orderBy: { createdAt: "desc" }, select: { supplier: true, supplierRef: { select: { name: true } } } }) : [];
  const names = [...new Set([...mine.map((b) => b.supplierRef?.name ?? b.supplier ?? ""), ...(await t.supplier.findMany({ where: { active: true }, select: { name: true } })).map((s) => s.name)].filter((n) => n && !junkAgent(n)))];
  const cand = names.filter((n) => {
    const nk = normalizeKey(n);
    return (k.length >= 1 && nk.includes(k)) || (nk.length >= 2 && k.includes(nk)) || (k.length >= 2 && (subseq(k, nk) || similarity(nk, k) >= 0.6));
  });
  if (cand.length) throw new AgentAsk(typed, cand.slice(0, 11), !!opts.allowNew);
  // 沒看過的代購：不直接建立，先問（打錯字就不會多出一個代購）
  if (opts.allowNew) throw new AgentAsk(typed, [], true);
  throw new BizError(`找不到代購「${typed}」。代購名稱要寫在最前面，例：小芷 已轉3433 留20賣貨便（也可以：診所 小芷 已轉3433）`);
}
