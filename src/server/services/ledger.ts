// 採購帳：一個系列一頁，一行一個代購（跟誰買、買了哪些、已轉多少）
// 背後照樣建採購團、記付款給代購、建商品，所以庫存、到貨、賺多少這些頁面都有資料
// KOCA／賣貨便上架、已賣：記成買家「KOCA」或「賣貨便」的訂單（上架＝待確認、已賣＝已確認），訂單明細備註記是哪一團的哪一項
import { BizError, type Tx } from "@/server/db";
import { audit, type Actor } from "./common";
import { normalizeKey, similarity } from "@/lib/normalize";
import { parseLedger, DEFAULT_RULES, type LedgerLine, type LedgerRules, type Mark } from "@/lib/ledger-parse";
import { createBatch, addBatchCost, deleteBatch } from "./purchase";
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

type SeriesProduct = { id: string; name: string; estCostTwd: number | null; salePriceTwd: number | null; keys: string[] };

async function seriesProducts(t: Tx, categoryId: string): Promise<SeriesProduct[]> {
  const ps = await t.product.findMany({ where: { archivedAt: null, categories: { some: { categoryId } } }, include: { aliases: true }, orderBy: { name: "asc" } });
  return ps.map((p) => ({ id: p.id, name: p.name, estCostTwd: p.estCostTwd, salePriceTwd: p.salePriceTwd, keys: [normalizeKey(p.name), ...p.aliases.map((a) => a.normalized)].filter(Boolean) }));
}

type Hit = { status: "exact" | "ambiguous" | "none"; product: SeriesProduct | null; candidates: SeriesProduct[] };

/** 一個字對到這系列的哪個商品：完全一樣 → 只有一個包含它的 → 很像的列出來讓人選 */
function findProduct(ps: SeriesProduct[], text: string): Hit {
  const k = normalizeKey(text);
  if (!k) return { status: "none", product: null, candidates: [] };
  const exact = ps.filter((p) => p.keys.includes(k));
  if (exact.length === 1) return { status: "exact", product: exact[0], candidates: exact };
  if (exact.length > 1) return { status: "ambiguous", product: null, candidates: exact };
  const contains = ps.filter((p) => p.keys.some((x) => k.length >= 2 && (x.includes(k) || k.includes(x))));
  if (contains.length === 1) return { status: "exact", product: contains[0], candidates: contains };
  if (contains.length > 1) return { status: "ambiguous", product: null, candidates: contains };
  const near = ps
    .map((p) => ({ p, s: Math.max(...p.keys.map((x) => similarity(x, k))) }))
    .filter((x) => x.s >= 0.5)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.p)
    .slice(0, 5);
  return { status: "none", product: null, candidates: near };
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
      if (h.status === "ambiguous" && it.qty === 1 && it.price == null && !it.mark && h.candidates.length >= 2) {
        // 只有前綴（醫生、護士）：記住，套到後面的角色
        prefix = it.text;
        continue;
      }
      hit = h;
      if (h.status !== "exact" && prefix) text = prefix + it.text;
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
    const each = Math.max(0, Math.round((line.total - extra - known) / q));
    for (const i of unknown) {
      i.price = each;
      i.priceFrom = "split";
    }
  } else if (unknown.length) warnings.push(`${unknown.map((i) => i.text).join("、")} 沒有單價（可以在角色後面直接寫，例：小甲蟲458）`);
  const goods = items.reduce((a, i) => a + (i.price ?? 0) * i.qty, 0);
  const calc = goods + extra;
  if (line.total != null && Math.abs(line.total - calc) > 0 && !unknown.length) warnings.push(`寫的總額 ${line.total.toLocaleString()} 跟單價算的 ${calc.toLocaleString()} 不一樣，照寫的總額`);
  return { items, total: line.total ?? calc, totalGiven: line.total, warnings };
}

/** 打字時即時看「看得懂什麼」：不寫資料 */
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
    return { noAgent, raw: l.raw, agent: l.agent, paid: l.paid.reduce((a, x) => a + x, 0), ship: l.ship, extra2: l.extra2 ?? 0, need2: l.need2, ...m, warnings: [...m.warnings, ...(l.skipped.length ? [`看不懂：${l.skipped.join(" ")}`] : [])] };
  });
  return { series: parsed.series, lines, ignored: parsed.ignored };
}

export type CommitItem = { productId: string | null; newName?: string | null; qty: number; price: number | null; mark: Mark };
export type CommitLine = { agent: string; items: CommitItem[]; paid: number; ship: number; extra2: number; need2: boolean; raw: string };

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
      notes: [`${LEDGER_TAG}：${l.raw}`, l.need2 ? "需二補" : null].filter(Boolean).join("\n"),
      items: items.map((i) => ({ productId: i.productId, qty: i.qty, unitCost: i.unitCost, currency: "TWD" })),
    });
    batchIds.push(b.id);
    // 採購帳記的＝代購說買到了：直接算「一定到」（不用再去對單）；沒買到的之後用「沒買到」砍
    for (const it of await t.purchaseBatchItem.findMany({ where: { batchId: b.id }, select: { id: true, qty: true } })) await t.purchaseBatchItem.update({ where: { id: it.id }, data: { confirmedQty: it.qty } });
    if (l.ship > 0) await addBatchCost(t, actor, { batchId: b.id, kind: "TW_DOMESTIC_SHIPPING", currency: "TWD", amount: l.ship, method: "BY_QTY", note: "賣貨便" });
    if (l.extra2 > 0) await addBatchCost(t, actor, { batchId: b.id, kind: "OTHER", currency: "TWD", amount: l.extra2, method: "BY_QTY", note: "二補" });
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
    due: rows.reduce((a, r) => a + Math.max(0, r.total - r.paid), 0),
    dueAgents: rows.filter((r) => r.total - r.paid > 0).map((r) => r.agent),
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
  for (const b of mine)
    for (const i of b.items) {
      if (i.qty - i.cancelledQty <= 0) continue;
      names.add(i.product.name);
      const keys = [normalizeKey(i.product.name), ...i.product.aliases.map((a) => a.normalized)];
      if (keys.includes(k) || (k.length >= 2 && keys.some((x) => x.includes(k)))) return { hit: { batchItemId: i.id, batchId: b.id, agent: b.supplierRef?.name ?? b.supplier ?? agent, name: i.product.name, qty: i.qty - i.cancelledQty, categoryId: b.categoryId }, candidates: [] };
    }
  return { hit: null, candidates: mine.length ? [...names] : [] };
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
