// LINE 記帳機器人（另一個官方帳號）：傳採購帳文字自動記、查自己的庫存
// 只理綁定過的 LINE（在 APP 設定產生綁定碼，傳「綁定 123456」）；綁定就知道是誰（JING 或宸），記的、看的都只有自己的
// 狀態都放 AppSetting：linebot:bind:<LINE id>、linebot:code:<碼>、linebot:pending:<LINE id>、linebot:undo:<碼>、linebot:lastcat:<LINE id>
import { randomInt, randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { BizError, type Tx } from "@/server/db";
import { normalizeKey, similarity } from "@/lib/normalize";
import { audit, type Actor } from "./common";
import { previewLedger, getLedgerRules, commitLedger, undoLedger, ledgerView, cutLedger, uncutLedger, refundLedger, unrefundLedger, settleLedger, unsettleLedger, markLedger, unmarkLedger, seriesDone, undoSeriesDone, agentOf, agentExact, saveAgentAlias, matchProductNames, noticeReconcile, setJpShip, undoJpShip, AgentAsk, type Status, type CommitLine, type ResolvedLine } from "./ledger";
import { addProductAlias, saveCategory, listCustomCategoryTypes } from "./catalog";
import { categoryType, costKind } from "@/lib/labels";
import { seriesProfit } from "./preorder";
import { getPlatformFees } from "./settings";
import { alt, junkAgent, parseLedger, DEFAULT_RULES, type LedgerRules } from "@/lib/ledger-parse";

const BOT: Actor = { userId: null };
const CODE_MIN = 10;
const PENDING_MIN = 30;
const PAGE = 4;

// ── 回給 LINE 的訊息 ──
export type QuickItem = { label: string; data?: string; text?: string; uri?: string };
export type BotMessage = { text: string; quick?: QuickItem[]; flex?: Record<string, unknown> };

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const nt = (n: number) => n.toLocaleString("en-US");

/** 轉成 LINE 的訊息格式（快速回覆按鈕最多 13 個、字最多 20 個） */
export function toLine(m: BotMessage) {
  const items = (m.quick ?? []).slice(0, 13).map((q) => ({
    type: "action",
    action: q.uri
      ? { type: "uri", label: cut(q.label, 20), uri: q.uri }
      : q.data
        ? { type: "postback", label: cut(q.label, 20), data: q.data.slice(0, 300), displayText: cut(q.label, 60) }
        : { type: "message", label: cut(q.label, 20), text: (q.text ?? q.label).slice(0, 300) },
  }));
  const qr = items.length ? { quickReply: { items } } : {};
  if (m.flex) return { type: "flex", altText: cut(m.text.replace(/\s+/g, " "), 390), contents: m.flex, ...qr };
  return { type: "text", text: cut(m.text, 4900), ...qr };
}

/** LINE 簽章：用頻道密鑰對內容做 HMAC-SHA256，跟標頭比對 */
export function verifyLineSignature(secret: string, body: string, sig: string | null) {
  if (!secret || !sig) return false;
  const want = createHmac("sha256", secret).update(body).digest();
  let got: Buffer;
  try {
    got = Buffer.from(sig, "base64");
  } catch {
    return false;
  }
  return got.length === want.length && timingSafeEqual(got, want);
}

// ── 卡片（跟訂購頁通知同一個樣子：玫瑰色標題、白底、右邊金額） ──
const ROSE = "#B4505E";
const INK = "#3B2F2A";
const MUTE = "#7A6C64";
const GOOD = "#2C6B38";
const BAD = "#C62828";
const WARN = "#A15C00";
const tx_ = (text: string, o: Record<string, unknown> = {}) => ({ type: "text", text: text || " ", size: "sm", color: INK, wrap: true, ...o });
const pair = (l: string, r: string, lo: Record<string, unknown> = {}, ro: Record<string, unknown> = {}) => ({
  type: "box",
  layout: "horizontal",
  spacing: "md",
  contents: [tx_(l, { flex: 5, ...lo }), tx_(r, { flex: 3, align: "end", wrap: false, ...ro })],
});
const sep = (margin = "md") => ({ type: "separator", margin });
/** 表格一行有底色、一行沒有，橫著對數字比較不會看錯行 */
const zebra = (i: number) => ({ margin: "none", paddingTop: "7px", paddingBottom: "7px", paddingStart: "6px", paddingEnd: "6px", cornerRadius: "6px", ...(i % 2 === 0 ? { backgroundColor: "#F7EEF0" } : {}) });
const headPad = { paddingStart: "6px", paddingEnd: "6px" };
function bubble(eyebrow: string, title: string, body: Record<string, unknown>[], footer?: Record<string, unknown>[], size: "mega" | "giga" = "mega") {
  return {
    type: "bubble",
    size,
    header: { type: "box", layout: "vertical", backgroundColor: ROSE, paddingAll: "14px", contents: [tx_(eyebrow, { size: "xxs", color: "#FFFFFF" }), tx_(title, { size: "lg", weight: "bold", color: "#FFFFFF" })] },
    body: { type: "box", layout: "vertical", spacing: "sm", contents: body },
    ...(footer?.length ? { footer: { type: "box", layout: "horizontal", spacing: "sm", contents: footer } } : {}),
  };
}
const linkBtn = (label: string, action: Record<string, unknown>) => ({ type: "button", style: "link", color: ROSE, height: "sm", action: { label, ...action } });
const dueText = (total: number, paid: number) => {
  const d = total - paid;
  if (total === 0) return { t: "還沒有單價", c: MUTE };
  return d > 0 ? { t: `還要轉 ${nt(d)}`, c: BAD } : d < 0 ? { t: `多轉 ${nt(-d)}`, c: WARN } : { t: "付清", c: GOOD };
};

// ── 設定值小工具 ──
async function getJson<T>(t: Tx, key: string): Promise<T | null> {
  const r = await t.appSetting.findUnique({ where: { key } });
  if (!r) return null;
  try {
    return JSON.parse(r.value) as T;
  } catch {
    return null;
  }
}
const putJson = (t: Tx, key: string, v: unknown) => t.appSetting.upsert({ where: { key }, create: { key, value: JSON.stringify(v) }, update: { value: JSON.stringify(v) } });
const del = (t: Tx, key: string) => t.appSetting.deleteMany({ where: { key } });

// ── 綁定 ──

/** APP 設定按「產生綁定碼」：6 位數字，10 分鐘內有效 */
export async function createBindCode(t: Tx, actor: Actor, operatorId: string) {
  const op = await t.operator.findUnique({ where: { id: operatorId }, select: { id: true, name: true } });
  if (!op) throw new BizError("找不到經營者");
  // 清掉這個人舊的碼和過期的碼
  const old = await t.appSetting.findMany({ where: { key: { startsWith: "linebot:code:" } } });
  const now = Date.now();
  for (const o of old) {
    try {
      const v = JSON.parse(o.value) as { operatorId: string; exp: number };
      if (v.exp < now || v.operatorId === operatorId) await del(t, o.key);
    } catch {
      await del(t, o.key);
    }
  }
  let code = "";
  for (let i = 0; i < 20; i++) {
    code = String(randomInt(100000, 1000000));
    if (!(await t.appSetting.findUnique({ where: { key: `linebot:code:${code}` } }))) break;
  }
  const exp = now + CODE_MIN * 60_000;
  await putJson(t, `linebot:code:${code}`, { operatorId, exp });
  await audit(t, actor, "linebot.code", "Operator", operatorId, {});
  return { code, exp, name: op.name };
}

/** 這個經營者綁了幾個 LINE */
export async function listBindings(t: Tx, operatorId: string) {
  const rows = await t.appSetting.findMany({ where: { key: { startsWith: "linebot:bind:" } } });
  return rows
    .map((r) => ({ key: r.key, lineUserId: r.key.slice("linebot:bind:".length), v: (() => { try { return JSON.parse(r.value) as { operatorId: string; name?: string; at?: number }; } catch { return null; } })() }))
    .filter((r) => r.v?.operatorId === operatorId)
    .map((r) => ({ lineUserId: r.lineUserId, name: r.v?.name ?? "LINE", at: r.v?.at ?? null }));
}

export async function unbind(t: Tx, actor: Actor, operatorId: string, lineUserId: string) {
  const v = await getJson<{ operatorId: string }>(t, `linebot:bind:${lineUserId}`);
  if (!v || v.operatorId !== operatorId) throw new BizError("找不到這個綁定");
  await del(t, `linebot:bind:${lineUserId}`);
  await del(t, `linebot:pending:${lineUserId}`);
  await audit(t, actor, "linebot.unbind", "Operator", operatorId, {});
}

async function boundOperator(t: Tx, lineUserId: string) {
  const v = await getJson<{ operatorId: string }>(t, `linebot:bind:${lineUserId}`);
  if (!v) return null;
  return t.operator.findFirst({ where: { id: v.operatorId, active: true }, select: { id: true, name: true } });
}

// ── 系列 ──

type Cat = { id: string; name: string };
function matchCats(cats: Cat[], q: string): Cat[] {
  const k = normalizeKey(q);
  if (!k) return [];
  const exact = cats.filter((c) => normalizeKey(c.name) === k);
  if (exact.length) return exact;
  if (k.length < 2) return [];
  const hit = cats.filter((c) => {
    const n = normalizeKey(c.name);
    return n.includes(k) || k.includes(n);
  });
  if (hit.length || k.length < 3) return hit;
  // 少打幾個字：「聖誕市集」→「2026 聖誕節市集」（字的順序一樣、中間少了幾個字）
  return cats.filter((c) => inOrder(k, normalizeKey(c.name)));
}
/** q 的每個字照順序都出現在 n 裡 */
const inOrder = (q: string, n: string) => {
  let i = 0;
  for (const ch of n) if (ch === q[i]) i++;
  return i === q.length;
};
const similarCats = (cats: Cat[], q: string) =>
  cats
    .map((c) => ({ c, s: similarity(normalizeKey(c.name), normalizeKey(q)) }))
    .filter((x) => x.s >= 0.3)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.c);

const activeCats = (t: Tx) => t.category.findMany({ where: { active: true }, orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }], select: { id: true, name: true } });

/** 這個人有買過的系列（最近買的在前面） */
async function myCats(t: Tx, owner: string): Promise<Cat[]> {
  const bs = await t.purchaseBatch.findMany({ where: { orderedById: owner, status: { not: "CANCELLED" }, categoryId: { not: null } }, orderBy: { createdAt: "desc" }, select: { categoryId: true, category: { select: { name: true } } } });
  const seen = new Map<string, string>();
  for (const b of bs) if (b.categoryId && !seen.has(b.categoryId)) seen.set(b.categoryId, b.category?.name ?? "");
  return [...seen.entries()].map(([id, name]) => ({ id, name }));
}

// ── 等使用者選的 ──
type Pending = { text: string; catId: string | null; seriesFirst: boolean; seriesName: string | null; picks: Record<string, string>; allNew?: boolean; seriesHead?: number; fromLast?: boolean; jpShip?: number; newAgents?: string[]; typeOpts?: { type: string; custom: string | null; label: string }[]; eventId: string; at: number };

async function typeOptions(t: Tx) {
  const custom = await listCustomCategoryTypes(t);
  return [
    ...["STORE_LIMITED", "FESTIVAL", "REGION", "SERIES", "ICHIBAN"].map((k) => ({ type: k, custom: null as string | null, label: categoryType[k] })),
    ...custom.slice(0, 6).map((c) => ({ type: "CUSTOM", custom: c as string | null, label: c })),
    { type: "GENERAL", custom: null as string | null, label: categoryType.GENERAL },
  ];
}

// ── 看不懂的訊息：存起來（最多 50 則），之後一次整理成固定寫法 ──
const UNKNOWN = "linebot:unknown";
export type UnknownMsg = { at: number; text: string; reason: string; ai: string | null };
/** 帳號、電話、地址這種不存：有這些字的整行拿掉，長數字遮掉 */
export function maskPrivate(text: string) {
  return text
    .split(/\r?\n/)
    .filter((l) => !/帳號|銀行|代碼|電話|手機|地址|收件|身分證/.test(l))
    .join("\n")
    .replace(/\d[\d-]{7,}\d/g, "（已隱藏）");
}
async function logUnknown(t: Tx, text: string, reason: string, ai: string | null = null) {
  if (!text.trim()) return;
  const list = (await getJson<UnknownMsg[]>(t, UNKNOWN)) ?? [];
  list.unshift({ at: Date.now(), text: maskPrivate(text).slice(0, 800), reason, ai });
  await putJson(t, UNKNOWN, list.slice(0, 50));
}
export async function listUnknown(t: Tx): Promise<UnknownMsg[]> {
  return (await getJson<UnknownMsg[]>(t, UNKNOWN)) ?? [];
}
export async function clearUnknown(t: Tx, a: Actor) {
  await del(t, UNKNOWN);
  await audit(t, a, "linebot.unknown.clear", "AppSetting", UNKNOWN, {});
}

// ── 記住的說法：AI 整理過、你按了「對」的句子。下次打一樣的寫法（只有數字不同也算）就直接照記，不用再問 AI ──
const LEARNED = "linebot:learned";
export type Learned = { key: string; text: string; cmd: string; at: number; uses: number };
const NUM = /\d[\d,]*/g;
/** 比對用：空白統一、數字換成 #（金額不同也算同一種寫法） */
const learnKey = (s: string) => s.trim().replace(/\r?\n+/g, "\n").replace(/[ \t　]+/g, " ").replace(NUM, "#").toLowerCase();
async function learn(t: Tx, text: string, cmd: string) {
  const nums = (text.match(NUM) ?? []).map((x) => x.replace(/,/g, ""));
  // 標準寫法裡的數字，是原句第幾個數字就換成 {第幾個}；原句沒有的數字照抄
  const tpl = cmd.replace(NUM, (x) => {
    const i = nums.indexOf(x.replace(/,/g, ""));
    return i >= 0 ? `{${i}}` : x;
  });
  const key = learnKey(text);
  const list = ((await getJson<Learned[]>(t, LEARNED)) ?? []).filter((x) => x.key !== key);
  list.unshift({ key, text: maskPrivate(text).slice(0, 400), cmd: tpl.slice(0, 600), at: Date.now(), uses: 0 });
  await putJson(t, LEARNED, list.slice(0, 200));
}
/** 打的句子是記住的寫法：回傳換好數字的標準寫法 */
async function recall(t: Tx, text: string): Promise<string | null> {
  const list = (await getJson<Learned[]>(t, LEARNED)) ?? [];
  const key = learnKey(text);
  const hit = list.find((x) => x.key === key);
  if (!hit) return null;
  const nums = (text.match(NUM) ?? []).map((x) => x.replace(/,/g, ""));
  let bad = false;
  const cmd = hit.cmd.replace(/\{(\d+)\}/g, (_, i) => nums[Number(i)] ?? ((bad = true), ""));
  if (bad) return null;
  hit.uses += 1;
  await putJson(t, LEARNED, list);
  return cmd;
}
export async function listLearned(t: Tx): Promise<Learned[]> {
  return (await getJson<Learned[]>(t, LEARNED)) ?? [];
}
export async function forgetLearned(t: Tx, a: Actor, key: string) {
  const list = ((await getJson<Learned[]>(t, LEARNED)) ?? []).filter((x) => x.key !== key);
  await putJson(t, LEARNED, list);
  await audit(t, a, "linebot.learned.forget", "AppSetting", LEARNED, { key });
}

// ── 主程式：收到一則文字或按鈕 ──
export type BotEvent = { lineUserId: string; eventId: string; text?: string; postback?: string; displayName?: string | null; newAgents?: string[]; fromAi?: boolean; allSeries?: boolean };

/** 回覆的最後一則沒有按鈕時，附上常用的問法（點了就問，不用打字） */
export const DEFAULT_QUICK: QuickItem[] = [
  { label: "庫存", text: "庫存" },
  { label: "總結", text: "總結" },
  { label: "已付款未到貨", text: "已付款未到貨" },
  { label: "還欠多少", text: "還欠多少" },
  { label: "待出貨", text: "待出貨" },
  { label: "未確認", text: "未確認" },
  { label: "在路上", text: "在路上" },
  { label: "說明", text: "說明" },
];

export async function handleEvent(t: Tx, ev: BotEvent, appUrl: string): Promise<BotMessage[] | null> {
  const out = await handleEvent0(t, ev, appUrl);
  if (out?.length) {
    const last = out[out.length - 1];
    if (!last.quick?.length) out[out.length - 1] = { ...last, quick: DEFAULT_QUICK };
  }
  return out;
}

async function handleEvent0(t: Tx, ev: BotEvent, appUrl: string): Promise<BotMessage[] | null> {
  const text = (ev.text ?? "").trim();
  // 綁定：還沒綁也要能用
  const bm = text.match(/^綁定\s*(\d{6})$/);
  if (bm) return bind(t, ev, bm[1]);
  const op = await boundOperator(t, ev.lineUserId);
  if (!op) return null; // 沒綁定的不理
  const owner = op.id;
  try {
    if (ev.postback) return await onPostback(t, ev, owner, ev.postback, appUrl);
    if (!text) return null;
    const rules = await getLedgerRules(t);
    if (/^(說明|怎麼用|幫助|help|\?|？)$/i.test(text)) return [helpMenu(op.name)];
    const hm = text.match(/^說明\s*(.+)$/);
    if (hm) {
      const k = (Object.keys(HELP) as HelpKey[]).find((x) => HELP[x].title.includes(hm[1].trim()) || hm[1].includes(HELP[x].title.slice(0, 2)));
      if (k) return helpTopic(k, await helpCtx(t, ev, owner), rules);
    }
    if (/^取消$/.test(text)) {
      await del(t, `linebot:pending:${ev.lineUserId}`);
      await del(t, `linebot:await:${ev.lineUserId}`);
      return [{ text: "好，剛剛那筆不記了。" }];
    }
    // 按了「付其他金額」「改日本運費」之後只打數字
    const aw = await getJson<{ kind: "pay" | "jp"; catId: string | null; agent: string; at: number }>(t, `linebot:await:${ev.lineUserId}`);
    const num = /^([\d,]+)\s*元?\s*(?:(?:留|剩)\s*([\d,]+)\s*元?\s*(?:走|用)?\s*賣貨便)?$/.exec(text);
    if (aw && num && Date.now() - aw.at <= PENDING_MIN * 60_000) {
      await del(t, `linebot:await:${ev.lineUserId}`);
      const cn = aw.catId ? ((await t.category.findUnique({ where: { id: aw.catId }, select: { name: true } }))?.name ?? "") : "";
      const ag = aw.agent.replace(/\s+/g, "");
      const n = num[1].replace(/,/g, "");
      if (aw.kind === "jp") return (await tryJpShip(t, ev, owner, `${cn ? `${cn} ` : ""}${ag} 境內運${n}`, appUrl)) ?? [{ text: "沒有改成功，請重新按一次。" }];
      return (await handleEvent(t, { ...ev, text: `${cn ? `${cn}\n` : ""}${ag} 已轉${n}${num[2] ? ` 留${num[2].replace(/,/g, "")}賣貨便` : ""}`, allSeries: !aw.catId }, appUrl)) ?? [];
    }
    // 之前 AI 整理過、你按了「對」的寫法：直接照記（不用再問 AI）
    if (!ev.fromAi) {
      const cmd = await recall(t, text);
      if (cmd) return (await handleEvent(t, { ...ev, text: cmd, fromAi: true }, appUrl)) ?? [];
    }
    // 已付款、還沒到貨：「已付款未到貨」「付了沒到」「鎌倉 已付未到」
    const pu = text.match(/^(.*?)\s*(?:已付款?|已轉帳?|付了|付清|已付清)\s*(?:但|，|,)?\s*(?:未|沒|還沒|尚未)(?:有)?(?:到貨|到|收到)(?:的)?(?:有哪些|有什麼|嗎|？|\?)*$/s) ?? text.match(/^(.*?)\s*(?:未到貨|還沒到)(?:但|，|,)?\s*(?:已付款?|已付|付了)(?:的)?(?:有哪些|嗎|？|\?)*$/s);
    if (pu) return [await paidNotArrived(t, owner, (pu[1] ?? "").trim(), appUrl)];
    // 常用的問法（前面可以加系列）
    const qa = await tryQuestion(t, owner, text, appUrl);
    if (qa) return qa;
    // 「庫存」「庫存 ANA」「ANA 庫存」「ANA庫存」
    // 總結：「總結」看全部系列，「鎌倉 總結」看一個系列
    const sum0 = text.match(/^(?:總結|總覽|結算|摘要)\s*(.*)$/s) ?? text.match(/^(.+?)\s*(?:的)?(?:總結|總覽|結算|摘要)$/s);
    if (sum0) return await summary0(t, owner, (sum0[1] ?? "").trim(), appUrl);
    const sm = text.match(/^(?:查)?庫存\s*(.*)$/s) ?? text.match(/^(.+?)\s*(?:的)?庫存$/s);
    if (sm) return await stock(t, owner, (sm[1] ?? "").trim(), 0);
    // 跟代購對完：「YUANS 大佛兔兔+栗子全砍，其餘已匯款，留20賣貨便」（上面可以加一行系列）
    // 代購傳來的收款通知整段貼上（・品名 x1 $515）
    const nt0 = await tryNotice(t, ev, owner, text);
    if (nt0) return nt0;
    // 「星願 和服 境內運50」：日本境內運費改成這個金額
    const js = await tryJpShip(t, ev, owner, text, appUrl);
    if (js) return js;
    const pf = await tryProfit(t, owner, text, appUrl);
    if (pf) return pf;
    // 「聖誕市集\nYY\n全部沒買到」「YY Select 都沒買到」：這個代購（這個系列）的全部砍單
    const ca = await tryCutAll(t, ev, owner, text, appUrl);
    if (ca) return ca;
    const sd = await trySeriesDone(t, ev, owner, text, appUrl);
    if (sd) return sd;
    const st = await trySettle(t, ev, owner, text, rules, appUrl);
    if (st) return st;
    // 直接說哪幾隻賣掉／上架：「鎌倉\n大佛兔兔*2+繡球花兔兔*1 koca賣出」
    const sl = await trySell(t, ev, owner, text, appUrl);
    if (sl) return sl;
    // 「QQ 已退款500」「QQ 退500」
    const rm = text.match(new RegExp(`^(\\S+?)\\s*(?:${alt(rules.refund)})\\s*([\\d,]+)\\s*元?$`));
    if (rm) return await refund(t, ev, owner, rm[1], Number(rm[2].replace(/,/g, "")), appUrl);
    // 「QQ 醫生師傅沒買到」「QQ 醫生師傅*1 砍單」「砍單 QQ 醫生師傅」
    const CUT = new RegExp(`(${alt(rules.cut)})`);
    if (CUT.test(text) && !/\n/.test(text.trim())) {
      const body = text.replace(CUT, " ").trim();
      const toks = body.split(/[\s、,+＋]+/).filter(Boolean);
      if (toks.length >= 2) return await cutItems(t, ev, owner, toks[0], toks.slice(1), appUrl);
      return [{ text: "要寫哪個代購、哪個角色沒買到，例：QQ 醫生師傅沒買到" }];
    }
    // 剛剛問「是哪個系列」，直接打系列名稱回答（沒按按鈕）：當成選了那個系列
    const pend = await getJson<Pending>(t, `linebot:pending:${ev.lineUserId}`);
    if (pend && !pend.catId && pend.seriesName && !/\n/.test(text.trim()) && !/[*＊+＋$＄]/.test(text) && Date.now() - pend.at <= PENDING_MIN * 60_000) {
      // 打的字要是系列名稱本身或其中一部分（多打了別的字就不是在回答）
      const k = normalizeKey(text);
      const hit = matchCats(await activeCats(t), text).filter((c) => normalizeKey(c.name).includes(k) || inOrder(k, normalizeKey(c.name)));
      if (hit.length === 1) return await ledger(t, ev, owner, { ...pend, catId: hit[0].id, at: Date.now() }, appUrl);
    }
    // 其他都當採購帳
    await del(t, `linebot:pending:${ev.lineUserId}`);
    return await ledger(t, ev, owner, { text, catId: null, seriesFirst: false, seriesName: null, picks: {}, eventId: ev.eventId, at: Date.now() }, appUrl);
  } catch (e) {
    if (e instanceof AgentAsk && text && !ev.fromAi && (process.env.GEMINI_API_KEY || "").trim() && e.candidates.some((c) => normalizeKey(e.typed).startsWith(normalizeKey(c)) && normalizeKey(e.typed).length > normalizeKey(c).length + 2)) {
      // 「YUANS那邊江之島兔兔沒搶到」這種：代購名稱後面黏了一堆字，是句子沒拆對，交給 AI 整理
      return [await aiOrHelp(t, ev, ev.lineUserId ? (await boundOperator(t, ev.lineUserId))?.id ?? "" : "", text)];
    }
    if (e instanceof AgentAsk) {
      // 沒打全名：問是不是這個代購；選了就記住，接著把剛剛那句重新處理
      await putJson(t, `linebot:agentfix:${ev.lineUserId}`, { text: text || null, postback: ev.postback ?? null, eventId: ev.eventId, typed: e.typed, options: e.candidates, allowNew: e.allowNew, newAgents: ev.newAgents ?? [], at: Date.now() });
      if (!e.candidates.length)
        return [
          {
            text: `「${e.typed}」是新的代購嗎？按「是」才會建立。\n打錯字的話按「打錯了」，改好再傳一次。`,
            quick: [{ label: `是，新的代購 ${cut(e.typed, 10)}`, data: "afix|new" }, { label: "打錯了", data: "afix|no" }],
          },
        ];
      return [
        {
          text: `「${e.typed}」是哪個代購？選一次之後就會記住，下次打「${e.typed}」就是它。`,
          quick: [...e.candidates.map((c, i) => ({ label: c, data: `afix|${i}` })), ...(e.allowNew ? [{ label: `新的代購 ${e.typed}`, data: "afix|new" }] : []), { label: "都不是", data: "afix|no" }],
        },
      ];
    }
    if (e instanceof BizError) return [{ text: `沒有記成功：${e.message}` }];
    throw e;
  }
}

async function bind(t: Tx, ev: BotEvent, code: string): Promise<BotMessage[]> {
  const key = `linebot:code:${code}`;
  const v = await getJson<{ operatorId: string; exp: number }>(t, key);
  if (!v || v.exp < Date.now()) return [{ text: "綁定碼不對或過期了。請在 APP「設定 → LINE 記帳機器人」重新產生一組。" }];
  const op = await t.operator.findUnique({ where: { id: v.operatorId }, select: { id: true, name: true } });
  if (!op) return [{ text: "找不到這個經營者，請重新產生綁定碼。" }];
  await putJson(t, `linebot:bind:${ev.lineUserId}`, { operatorId: op.id, name: ev.displayName ?? "LINE", at: Date.now() });
  await del(t, key);
  await audit(t, BOT, "linebot.bind", "Operator", op.id, {});
  return [{ text: `綁好了，之後在這裡記的、查的都是「${op.name}」的。` }, helpMenu(op.name)];
}


async function onPostback(t: Tx, ev: BotEvent, owner: string, data: string, appUrl: string): Promise<BotMessage[] | null> {
  const [kind, a, b] = data.split("|");
  if (kind === "sfix") {
    const f = await getJson<{ text: string; eventId: string; at: number }>(t, `linebot:seriesfix:${ev.lineUserId}`);
    await del(t, `linebot:seriesfix:${ev.lineUserId}`);
    if (a === "all") {
      if (!f || Date.now() - f.at > PENDING_MIN * 60_000) return [{ text: "剛剛那筆等太久了，請重新傳一次。" }];
      return handleEvent(t, { lineUserId: ev.lineUserId, eventId: f.eventId, text: f.text, newAgents: ev.newAgents, allSeries: true }, appUrl);
    }
    const c = await t.category.findUnique({ where: { id: a }, select: { name: true } });
    if (!f || !c || Date.now() - f.at > PENDING_MIN * 60_000) return [{ text: "剛剛那筆等太久了，請重新傳一次。" }];
    return handleEvent(t, { lineUserId: ev.lineUserId, eventId: f.eventId, text: `${c.name}\n${f.text}`, newAgents: ev.newAgents }, appUrl);
  }
  if (kind === "nnew") {
    // 收款通知的新系列：先選種類 → 建好 → 照剛剛那張通知重新跑
    const f = await getJson<{ text: string; eventId: string; name: string; at: number }>(t, `linebot:noticenew:${ev.lineUserId}`);
    if (!f || Date.now() - f.at > PENDING_MIN * 60_000) return [{ text: "剛剛那筆等太久了，請重新貼一次。" }];
    const opts = await typeOptions(t);
    if (a === "ask") return [{ text: `新系列「${f.name}」是哪一種？`, quick: opts.map((o, i) => ({ label: o.label, data: `nnew|${i}` })) }];
    const o = opts[Number(a)];
    if (!o) return [{ text: "請重新貼一次。" }];
    await del(t, `linebot:noticenew:${ev.lineUserId}`);
    const exist = (await activeCats(t)).find((c) => normalizeKey(c.name) === normalizeKey(f.name));
    const c = exist ?? (await saveCategory(t, BOT, null, { name: f.name, type: o.type as Parameters<typeof saveCategory>[3]["type"], customType: o.custom }));
    return handleEvent(t, { lineUserId: ev.lineUserId, eventId: f.eventId, text: `${c.name}\n${f.text}`, newAgents: ev.newAgents }, appUrl);
  }
  if (kind === "notice") {
    type Extra = { catId: string; name: string; canonical: string };
    const f = await getJson<{ canonical: string; catId: string; jpShip: number; eventId: string; at: number; extras?: Extra[]; hint?: string; cuts?: { name: string; qty: number }[]; agent?: string; payAfter?: string; jpFix?: number; newAgents?: string[] }>(t, `linebot:notice:${ev.lineUserId}`);
    await del(t, `linebot:notice:${ev.lineUserId}`);
    // 剛剛按過「是，新的代購」：記的時候不要再問一次
    if (f?.newAgents?.length) ev = { ...ev, newAgents: [...(ev.newAgents ?? []), ...f.newAgents] };
    if (!f || Date.now() - f.at > PENDING_MIN * 60_000) return [{ text: "剛剛那筆等太久了，請重新貼一次。" }];
    if (a !== "yes") return [{ text: f.hint && a === "skip" ? `好，${f.hint}` : "好，沒有記。" }];
    const out: BotMessage[] = [];
    // 沒買到、帳上有的：先砍單（有自己的復原）
    if (f.cuts?.length && f.agent) out.push(await cutCard(t, ev, owner, f.agent, await cutLedger(t, BOT, { owner, agent: f.agent, items: f.cuts.map((c) => ({ text: c.name, qty: c.qty })), categoryId: f.catId }), appUrl));
    if (f.canonical) out.push(...(await ledger(t, { ...ev, eventId: f.eventId }, owner, { text: f.canonical, catId: f.catId, seriesFirst: false, seriesName: null, picks: {}, eventId: f.eventId, at: Date.now(), jpShip: f.jpShip }, appUrl)));
    if (f.jpFix && f.agent) {
      const cn = (await t.category.findUnique({ where: { id: f.catId }, select: { name: true } }))?.name ?? "";
      out.push(...((await tryJpShip(t, ev, owner, `${cn} ${f.agent.replace(/\s+/g, "")} 境內運${f.jpFix}`, appUrl)) ?? []));
    }
    if (f.payAfter) out.push(...((await handleEvent(t, { lineUserId: ev.lineUserId, eventId: `${f.eventId}:pay`, text: f.payAfter, newAgents: ev.newAgents }, appUrl)) ?? []));
    // 同一張通知裡別的系列的商品（例：9090景品）：接著問要不要記
    const [nx, ...rest] = f.extras ?? [];
    if (nx) {
      await putJson(t, `linebot:notice:${ev.lineUserId}`, { canonical: nx.canonical, catId: nx.catId, jpShip: 0, eventId: `${f.eventId}:${nx.catId}`, at: Date.now(), extras: rest, hint: f.hint });
      return [...out, { text: `同一張通知裡還有「${nx.name}」系列的商品，要接著記嗎？`, quick: [{ label: `接著記 ${nx.name}`, data: "notice|yes" }, { label: "不用", data: "notice|skip" }] }];
    }
    if (f.hint) return [...out, { text: f.hint }];
    return out;
  }
  if (kind === "ai") {
    const f = await getJson<{ command: string; eventId: string; text: string; at: number }>(t, `linebot:ai:${ev.lineUserId}`);
    await del(t, `linebot:ai:${ev.lineUserId}`);
    if (!f || Date.now() - f.at > PENDING_MIN * 60_000) return [{ text: "剛剛那筆等太久了，請重新傳一次。" }];
    if (a !== "yes") {
      await logUnknown(t, f.text, "AI 猜錯", f.command);
      return [await smartHelp(t, owner, f.text)];
    }
    // 記住這個說法：下次一樣的寫法直接照記
    await learn(t, f.text, f.command);
    // 照 AI 整理的寫法跑一次（之後的確認、復原都跟平常一樣）
    return handleEvent(t, { lineUserId: ev.lineUserId, eventId: `ai:${f.eventId}`, text: f.command, newAgents: ev.newAgents, fromAi: true }, appUrl);
  }
  if (kind === "help") {
    const k = a as HelpKey;
    if (!(k in HELP)) return [helpMenu("")];
    return helpTopic(k, await helpCtx(t, ev, owner), await getLedgerRules(t));
  }
  if (kind === "afix") {
    const f = await getJson<{ text: string | null; postback: string | null; eventId: string; typed: string; options: string[]; allowNew: boolean; newAgents: string[]; at: number }>(t, `linebot:agentfix:${ev.lineUserId}`);
    await del(t, `linebot:agentfix:${ev.lineUserId}`);
    if (!f || Date.now() - f.at > PENDING_MIN * 60_000) return [{ text: "剛剛那筆等太久了，請重新傳一次。" }];
    if (a === "no") return [{ text: `好，沒有記。代購名稱請打全名，或打得更完整一點。` }];
    const newAgents = [...f.newAgents];
    if (a === "new") newAgents.push(f.typed);
    else {
      const name = f.options[Number(a)];
      if (!name) return [{ text: "請重新傳一次。" }];
      await saveAgentAlias(t, BOT, f.typed, name);
    }
    // 重新處理剛剛那句（同一個編號，不會重複記）
    return handleEvent(t, { lineUserId: ev.lineUserId, eventId: f.eventId, text: f.text ?? undefined, postback: f.postback ?? undefined, newAgents }, appUrl);
  }
  if (kind === "undo") {
    const key = `linebot:undo:${a}`;
    const u = await getJson<{ kind?: "cut" | "refund" | "settle" | "mark" | "series" | "jpship"; jp?: Parameters<typeof undoJpShip>[2]; series?: Parameters<typeof undoSeriesDone>[2]; snaps?: Parameters<typeof unmarkLedger>[3]; settles?: { done: { batchItemId: string; qty: number }[]; payIds: string[]; confirmed?: { id: string; from: number }[]; costIds?: string[] }[]; batchIds: string[]; orderIds: string[]; done?: { batchItemId: string; qty: number }[]; parts?: { batchId: string; amount: number }[]; lineUserId: string; owner: string }>(t, key);
    if (!u || u.lineUserId !== ev.lineUserId) return [{ text: "這筆已經復原過，或找不到了。" }];
    await del(t, key);
    if (u.kind === "jpship") {
      await undoJpShip(t, BOT, u.jp!);
      return [{ text: "復原了，日本境內運費改回原本的。" }];
    }
    if (u.kind === "cut") {
      await uncutLedger(t, BOT, u.done ?? []);
      return [{ text: "復原了，剛剛砍掉的加回來了（算有買到）。" }];
    }
    if (u.kind === "series") {
      await undoSeriesDone(t, BOT, u.series!);
      return [{ text: "復原了，剛剛記的到貨、付款都改回去了。" }];
    }
    if (u.kind === "mark") {
      await unmarkLedger(t, BOT, owner, u.snaps ?? []);
      return [{ text: "復原了，剛剛改的上架、賣出都改回來了。" }];
    }
    if (u.kind === "settle") {
      for (const x of u.settles ?? []) await unsettleLedger(t, BOT, x);
      return [{ text: "復原了，剛剛砍的加回來、匯款刪掉了。" }];
    }
    if (u.kind === "refund") {
      await unrefundLedger(t, BOT, u.parts ?? []);
      return [{ text: "復原了，剛剛記的退款刪掉了。" }];
    }
    await undoLedger(t, BOT, { batchIds: u.batchIds, orderIds: u.orderIds });
    return [{ text: `復原了，剛剛記的 ${u.batchIds.length} 個代購都刪掉了。` }];
  }
  if (kind === "owe") {
    // 還欠多少：點代購、點系列 → 付清／付其他金額／改日本運費
    const rest = data.split("|");
    const catId = rest[2] && rest[2] !== "all" ? rest[2] : null;
    const agent = rest.slice(3).join("|");
    const mine = await myCats(t, owner);
    const rows = (await agentRows(t, owner, mine)).filter((r) => r.agent === agent && (!catId || r.catId === catId));
    const due = rows.reduce((x, r) => x + owe(r), 0);
    const keep = rows.reduce((x, r) => x + r.keep, 0);
    const cn = catId ? (mine.find((c) => c.id === catId)?.name ?? "") : "";
    const ag = agent.replace(/\s+/g, "");
    if (a === "a" || a === "s") {
      const open = rows.filter((r) => owe(r) > 0);
      const head = catId ? `${agent}｜${cn}\n應付 ${nt(rows[0]?.total ?? 0)}　已轉 ${nt(rows[0]?.paid ?? 0)}　${due > 0 ? `還要轉 ${nt(due)}` : due < 0 ? `代購要退 ${nt(-due)}` : "付清"}${keep > 0 ? `　走賣貨便 ${nt(keep)}` : ""}` : `${agent} 還要轉 NT$${nt(due)}${keep > 0 ? `（另走賣貨便 ${nt(keep)}）` : ""}\n${open.map((r) => `・${r.cat} ${nt(owe(r))}`).join("\n")}`;
      const q: QuickItem[] = [];
      if (due > 0) q.push({ label: cut(`${catId ? "付清" : "全部付清"} ${nt(due)}`, 20), data: `owe|full|${catId ?? "all"}|${agent}` });
      q.push({ label: "付其他金額", data: `owe|amt|${catId ?? "all"}|${agent}` });
      if (catId) q.push({ label: "改日本運費", data: `owe|jp|${catId}|${agent}` }, { label: "看還沒到的", data: `pna|${catId}|${agent}` });
      else for (const r of open.slice(0, 9)) q.push({ label: cut(`${r.cat} ${nt(owe(r))}`, 20), data: `owe|s|${r.catId}|${agent}` });
      return [{ text: `${head}\n\n要做什麼？按下面的按鈕`, quick: q }];
    }
    if (a === "full") {
      if (due <= 0) return [{ text: "這筆已經付清了。" }];
      return (await handleEvent(t, { lineUserId: ev.lineUserId, eventId: `owe:${ev.eventId}`, text: `${cn ? `${cn}\n` : ""}${ag} 已轉${due}`, newAgents: ev.newAgents, allSeries: !catId }, appUrl)) ?? [];
    }
    if (a === "amt" || a === "jp") {
      await putJson(t, `linebot:await:${ev.lineUserId}`, { kind: a === "jp" ? "jp" : "pay", catId, agent, at: Date.now() });
      return [{ text: a === "jp" ? `${agent}${cn ? `｜${cn}` : ""} 的日本境內運費是多少？\n只打數字就好，例：50` : `匯給 ${agent}${cn ? `（${cn}）` : "（全部系列一起）"}多少？\n只打數字就好，例：2470\n還有一點走賣貨便可以打：2430 留40賣貨便` }];
    }
    return null;
  }
  if (kind === "pna") {
    const c = await t.category.findUnique({ where: { id: a }, select: { id: true, name: true } });
    return c ? [await notArrivedItems(t, owner, c, b ?? "", appUrl)] : [{ text: "找不到這個系列。" }];
  }
  if (kind === "sum") {
    const c = await t.category.findUnique({ where: { id: a }, select: { id: true, name: true } });
    return c ? [(await seriesSummary(t, owner, c, appUrl)).msg] : [{ text: "找不到這個系列。" }];
  }
  if (kind === "profit") {
    const c = await t.category.findUnique({ where: { id: a }, select: { id: true, name: true } });
    return c ? [await profitCard(t, owner, c, appUrl)] : [{ text: "找不到這個系列。" }];
  }
  if (kind === "stock") {
    if (a === "p") return stock(t, owner, "", Number(b) || 0);
    if (a === "c") return stock(t, owner, "", 0, b);
    return null;
  }
  // 選系列／選商品：接著剛剛那筆
  const p = await getJson<Pending>(t, `linebot:pending:${ev.lineUserId}`);
  if (!p || Date.now() - p.at > PENDING_MIN * 60_000) return [{ text: "剛剛那筆等太久了，請重新傳一次。" }];
  if (kind === "cat") {
    if (a === "new") {
      const name = p.seriesName?.trim();
      if (!name) return [{ text: "請重新傳一次，第一行寫系列名稱。" }];
      const exist = (await activeCats(t)).find((c) => normalizeKey(c.name) === normalizeKey(name));
      if (exist) p.catId = exist.id;
      else {
        // 新系列：先選種類（跟 APP「種類與系列管理」一樣）
        p.typeOpts = await typeOptions(t);
        p.at = Date.now();
        await putJson(t, `linebot:pending:${ev.lineUserId}`, p);
        return [{ text: `新系列「${name}」是哪一種？`, quick: p.typeOpts.map((o, i) => ({ label: o.label, data: `ctype|${i}` })) }];
      }
    } else {
      const cat = await t.category.findUnique({ where: { id: a }, select: { id: true } });
      if (!cat) return [{ text: "找不到這個系列，請重新傳一次。" }];
      p.catId = cat.id;
    }
  } else if (kind === "ctype") {
    const o = p.typeOpts?.[Number(a)];
    const name = p.seriesName?.trim();
    if (!o || !name) return [{ text: "請重新傳一次。" }];
    const exist = (await activeCats(t)).find((c) => normalizeKey(c.name) === normalizeKey(name));
    const cat = exist ?? (await saveCategory(t, BOT, null, { name, type: o.type as Parameters<typeof saveCategory>[3]["type"], customType: o.custom }));
    p.catId = cat.id;
  } else if (kind === "head") {
    p.seriesHead = Number(a) === 1 ? 1 : 0;
  } else if (kind === "pick") {
    if (a === "all") p.allNew = true;
    else p.picks[a] = b;
  } else return null;
  return ledger(t, ev, owner, p, appUrl);
}

/** 採購帳文字：找系列 → 看得懂的直接記；對不到的先問 */
async function ledger(t: Tx, ev: BotEvent, owner: string, p: Pending, appUrl: string): Promise<BotMessage[]> {
  // 按過「是，新的代購」的：之後選角色、選系列都不要再問一次
  const na = [...new Set([...(p.newAgents ?? []), ...(ev.newAgents ?? [])])];
  if (na.length) {
    p = { ...p, newAgents: na };
    ev = { ...ev, newAgents: na };
  }
  const lines = p.text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  // 一塊一塊的寫法（代購／系列／品項 792/只 角色*1+角色*2）：系列在第二行
  const blk = parseLedger(p.text, { rules: await getLedgerRules(t) });
  if (!p.catId && blk.block) {
    const cats = await activeCats(t);
    // 上面兩行哪一行是系列：對得到系列的那行（都對不到就當第二行是系列）
    if (blk.heads.length >= 2) {
      if (p.seriesHead != null) blk.series = blk.heads[p.seriesHead];
      else {
        const h0 = matchCats(cats, blk.heads[0]).length > 0;
        const h1 = matchCats(cats, blk.heads[1]).length > 0;
        if (h0 && !h1) blk.series = blk.heads[0];
        else if (!h0 && !h1) {
          // 兩行都不是現有的系列：問哪一行是系列
          await putJson(t, `linebot:pending:${ev.lineUserId}`, p);
          return [{ text: `「${blk.heads[0]}」和「${blk.heads[1]}」哪一個是系列？（另一個當代購）\n（不記了就傳「取消」）`, quick: [0, 1].map((i) => ({ label: blk.heads[i], data: `head|${i}` })) }];
        }
      }
    }
    if (blk.series) {
      const hit = matchCats(cats, blk.series);
      if (hit.length === 1) p.catId = hit[0].id;
      else {
        p.seriesName = blk.series;
        await putJson(t, `linebot:pending:${ev.lineUserId}`, p);
        if (hit.length > 1) return [{ text: `「${blk.series}」對到好幾個系列，是哪一個？`, quick: hit.slice(0, 12).map((c) => ({ label: c.name, data: `cat|${c.id}` })) }];
        const near = similarCats(cats, blk.series).slice(0, 11);
        return [{ text: `沒有「${blk.series}」這個系列。要新建，還是下面哪一個？\n（不記了就傳「取消」）`, quick: [{ label: `新建 ${blk.series}`, data: "cat|new" }, ...near.map((c) => ({ label: c.name, data: `cat|${c.id}` }))] }];
      }
    } else {
      const last = await getJson<{ catId: string }>(t, `linebot:lastcat:${ev.lineUserId}`);
      const lastCat = last ? cats.find((c) => c.id === last.catId) : null;
      if (lastCat) {
        p.catId = lastCat.id;
        p.fromLast = true;
      }
      else {
        await putJson(t, `linebot:pending:${ev.lineUserId}`, p);
        const mine = (await myCats(t, owner)).slice(0, 12);
        return [{ text: "要記在哪個系列？（代購名稱下一行寫系列名稱就不用選）", quick: (mine.length ? mine : cats.slice(0, 12)).map((c) => ({ label: c.name, data: `cat|${c.id}` })) }];
      }
    }
  }
  if (!p.catId) {
    const cats = await activeCats(t);
    const first = lines[0] ?? "";
    const hit = lines.length > 1 ? matchCats(cats, first) : [];
    if (hit.length === 1) {
      p.catId = hit[0].id;
      p.seriesFirst = true;
    } else if (hit.length > 1) {
      p.seriesFirst = true;
      p.seriesName = first;
      await putJson(t, `linebot:pending:${ev.lineUserId}`, p);
      return [{ text: `「${first}」對到好幾個系列，是哪一個？`, quick: hit.slice(0, 12).map((c) => ({ label: c.name, data: `cat|${c.id}` })) }];
    } else if (lines.length > 1 && !/\d/.test(first) && !/[❌✅]/.test(first)) {
      // 第一行看起來是系列名稱，但沒有這個系列：問要新建還是選現有的
      p.seriesFirst = true;
      p.seriesName = first;
      await putJson(t, `linebot:pending:${ev.lineUserId}`, p);
      const near = similarCats(cats, first).slice(0, 11);
      return [{ text: `沒有「${first}」這個系列。要新建，還是下面哪一個？\n（不記了就傳「取消」）`, quick: [{ label: `新建 ${first}`, data: "cat|new" }, ...near.map((c) => ({ label: c.name, data: `cat|${c.id}` }))] }];
    } else {
      const last = await getJson<{ catId: string }>(t, `linebot:lastcat:${ev.lineUserId}`);
      const lastCat = last ? cats.find((c) => c.id === last.catId) : null;
      if (lastCat) {
        p.catId = lastCat.id;
        p.fromLast = true;
      }
      else {
        // 沒有數字、沒有 * + 的一句話：不像在記採購，不要問系列
        if (!/[\d*＊+＋]/.test(p.text)) return [await aiOrHelp(t, ev, owner, p.text)];
        await putJson(t, `linebot:pending:${ev.lineUserId}`, p);
        const mine = (await myCats(t, owner)).slice(0, 12);
        return [{ text: "要記在哪個系列？（下次第一行寫系列名稱就不用選）", quick: (mine.length ? mine : cats.slice(0, 12)).map((c) => ({ label: c.name, data: `cat|${c.id}` })) }];
      }
    }
  }
  const catId = p.catId!;
  const cat = await t.category.findUnique({ where: { id: catId }, select: { id: true, name: true } });
  if (!cat) throw new BizError("找不到系列");
  const pv = await previewLedger(t, { categoryId: catId, text: p.text, seriesFirst: p.seriesFirst });
  if (!pv.lines.length) {
    await del(t, `linebot:pending:${ev.lineUserId}`);
    return [await aiOrHelp(t, ev, owner, p.text)];
  }
  // 代購名稱怪怪的（「留20賣貨便」「已付1585」這種被當成代購）：格式沒看懂，交給 AI，不要亂記
  if (!ev.fromAi && (process.env.GEMINI_API_KEY || "").trim() && pv.lines.some((l) => /\d|賣貨便|運費|已付|已轉|已匯|沒買到/.test(l.agent))) {
    await del(t, `linebot:pending:${ev.lineUserId}`);
    return [await aiOrHelp(t, ev, owner, p.text)];
  }
  const bad = pv.lines.find((l) => l.noAgent);
  if (bad) {
    await del(t, `linebot:pending:${ev.lineUserId}`);
    return [{ text: `沒有記：「${bad.agent.replace(/[\d*]+$/, "")}」是角色，最前面要先寫跟誰買（代購名稱）。\n例：QQ ${bad.raw}` }];
  }
  // 沒寫系列（用上一次的）又全部都對不到、或打的是系列名稱：多半不是在記採購，不要問要不要新建
  const allItems = pv.lines.flatMap((l) => l.items);
  const cats0 = await activeCats(t);
  const looksSeries = allItems.some((it) => it.status !== "exact" && cats0.some((c) => normalizeKey(c.name) === normalizeKey(it.text)));
  if (!Object.keys(p.picks).length && !p.allNew && (looksSeries || (p.fromLast && allItems.length > 0 && allItems.every((it) => it.status !== "exact")))) {
    await del(t, `linebot:pending:${ev.lineUserId}`);
    return [await aiOrHelp(t, ev, owner, p.text)];
  }
  // 代購沒打全名：先問（可以選「新的代購」）
  for (const l of pv.lines) l.agent = await agentOf(t, l.agent, { owner, allowNew: true, newAgents: ev.newAgents });
  // 對不到的：有像的、好幾個的一次問一個；完全沒有像的一起問「全部新建嗎」
  const plain: string[] = [];
  for (let li = 0; li < pv.lines.length; li++)
    for (let ii = 0; ii < pv.lines[li].items.length; ii++) {
      const it = pv.lines[li].items[ii];
      const k = `${li}-${ii}`;
      if (it.status === "exact" || p.picks[k]) continue;
      if (it.status === "new" && !it.candidates.length) {
        if (!p.allNew && !plain.includes(it.text)) plain.push(it.text);
        continue;
      }
      await putJson(t, `linebot:pending:${ev.lineUserId}`, { ...p, at: Date.now() });
      const q = it.status === "ambiguous" ? `「${it.text}」是哪一個？（${pv.lines[li].agent}）` : `「${cat.name}」沒有「${it.text}」。要新建，還是下面哪一個？（${pv.lines[li].agent}）`;
      return [{ text: `${q}\n（不記了就傳「取消」）`, quick: [...it.candidates.slice(0, 11).map((c) => ({ label: c.name, data: `pick|${k}|${c.id}` })), { label: `新建 ${it.text}`, data: `pick|${k}|new` }] }];
    }
  // 要新建的名稱怪怪的（有・ $ * 數字）：多半是格式沒看懂，先交給 AI
  if (plain.length && !p.allNew && plain.some((x) => /[・•*$＄]|\d/.test(x)) && (process.env.GEMINI_API_KEY || "").trim() && !ev.fromAi) {
    await del(t, `linebot:pending:${ev.lineUserId}`);
    return [await aiOrHelp(t, ev, owner, p.text)];
  }
  if (plain.length) {
    await putJson(t, `linebot:pending:${ev.lineUserId}`, { ...p, at: Date.now() });
    return [{ text: `「${cat.name}」還沒有：${plain.join("、")}\n要全部新建嗎？（打錯字的話傳「取消」，改好再傳一次）`, quick: [{ label: "全部新建", data: "pick|all|new" }, { label: "取消", text: "取消" }] }];
  }
  // 選了現有商品的：記成別名，下次就認得
  for (const [k, pid] of Object.entries(p.picks)) {
    if (pid === "new") continue;
    const [li, ii] = k.split("-").map(Number);
    const it = pv.lines[li]?.items[ii];
    if (it && it.status === "new") {
      try {
        await addProductAlias(t, BOT, pid, it.text);
      } catch {
        /* 別名已被別的商品用了：這次照樣記，只是不記別名 */
      }
    }
  }
  // 只寫「留20賣貨便」、又有日本境內運費：運費也是匯款的一部分
  for (const l of pv.lines.slice(0, 1)) if (l.paidAuto && (p.jpShip ?? 0) > 0) l.paid += p.jpShip!;
  const commit: CommitLine[] = pv.lines.map((l, li) => ({
    agent: l.agent,
    raw: l.raw,
    paid: l.paid,
    reserve: l.reserve,
    ship: l.ship,
    extra2: l.extra2,
    need2: l.need2,
    jpShip: li === 0 ? (p.jpShip ?? 0) : 0,
    items: l.items.map((it, ii) => {
      const pk = p.picks[`${li}-${ii}`];
      const pid = pk === "new" ? null : (pk ?? it.productId);
      return { productId: pid, newName: pid ? null : it.text, qty: it.qty, price: it.price, mark: it.mark };
    }),
  }));
  const res = await commitLedger(t, BOT, { categoryId: catId, owner, lines: commit, idemKey: `line:${p.eventId}` });
  await del(t, `linebot:pending:${ev.lineUserId}`);
  await putJson(t, `linebot:lastcat:${ev.lineUserId}`, { catId, agent: pv.lines[pv.lines.length - 1]?.agent ?? null });
  const undoKey = randomBytes(6).toString("hex");
  await putJson(t, `linebot:undo:${undoKey}`, { ...res, lineUserId: ev.lineUserId, owner });
  const url = `${appUrl}/ledger?cat=${catId}`;
  // 日本境內運費也算在應付裡（卡片要跟帳上一樣）
  const shown: (ResolvedLine & { jp?: number })[] = pv.lines.map((l, i) => (i === 0 && (p.jpShip ?? 0) > 0 ? { ...l, total: l.total + p.jpShip!, jp: p.jpShip } : l));
  return [{ text: summary(cat.name, shown, p.picks), flex: ledgerCard(cat.name, shown, p.picks, undoKey, url), quick: [{ label: "這系列庫存", data: `stock|c|${catId}` }, { label: "庫存", text: "庫存" }] }];
}

const itemName = (it: ResolvedLine["items"][number], pick: string | undefined) => (pick && pick !== "new" ? (it.candidates.find((c) => c.id === pick)?.name ?? it.text) : (it.productName ?? it.text));

/** 「留20賣貨便」：剩下的剛好是留的 → 不算欠，寫走賣貨便 */
const keepText = (l: { total: number; paid: number; reserve: number }) => (l.reserve > 0 && l.total - l.paid === l.reserve ? { t: `賣貨便 ${nt(l.reserve)}`, c: MUTE } : null);

/** 記好了的卡片：一個代購一塊（名稱＋右邊還要轉多少；角色 × 數量、右邊金額）；最下面合計 */
function ledgerCard(catName: string, lines: (ResolvedLine & { jp?: number })[], picks: Record<string, string>, undoKey: string, url: string) {
  const body: Record<string, unknown>[] = [];
  let total = 0;
  let paid = 0;
  lines.forEach((l, li) => {
    if (li > 0) body.push(sep("lg"));
    const d = keepText(l) ?? dueText(l.total, l.paid);
    body.push(pair(l.agent, d.t, { weight: "bold", size: "md" }, { color: d.c, weight: "bold" }));
    l.items.forEach((it, ii) => {
      const pk = picks[`${li}-${ii}`];
      const isNew = pk === "new" || (!pk && it.status === "new");
      const tag = it.mark === "koca" ? "　KOCA 上架" : it.mark === "myship" ? "　賣貨便上架" : it.mark === "sold" ? "　已賣" : "";
      body.push({
        type: "box",
        layout: "horizontal",
        spacing: "md",
        contents: [
          { type: "text", wrap: true, flex: 5, size: "sm", color: INK, contents: [{ type: "span", text: `${itemName(it, pk)} × ${it.qty}` }, ...(isNew ? [{ type: "span", text: "（新）", color: MUTE, size: "xs" }] : []), ...(tag ? [{ type: "span", text: tag, color: ROSE, size: "xs" }] : [])] },
          tx_(it.price != null ? nt(it.price * it.qty) : "沒單價", { flex: 2, align: "end", wrap: false, color: it.price != null ? INK : MUTE }),
        ],
      });
    });
    if (l.ship > 0) body.push(pair("賣貨便運費", nt(l.ship), { color: MUTE }, { color: MUTE }));
    if (l.jp) body.push(pair("日本境內運費", nt(l.jp), { color: MUTE }, { color: MUTE }));
    if (l.extra2 > 0) body.push(pair("二補", nt(l.extra2), { color: MUTE }, { color: MUTE }));
    body.push(pair(`應付 ${nt(l.total)}`, `已轉 ${nt(l.paid)}`, { size: "xs", color: MUTE }, { size: "xs", color: MUTE }));
    if (l.need2) body.push(tx_("需二補", { size: "xs", color: WARN }));
    for (const w of l.warnings) body.push({ type: "box", layout: "vertical", backgroundColor: "#F6F0E9", cornerRadius: "8px", paddingAll: "8px", contents: [tx_(w, { size: "xs" })] });
    total += l.total;
    paid += l.paid;
  });
  body.push(sep("lg"));
  body.push(pair("合計應付", `NT$ ${nt(total)}`, { weight: "bold" }, { weight: "bold" }));
  body.push(pair("已轉", `NT$ ${nt(paid)}`, {}, {}));
  const keepAll = lines.reduce((a, l) => a + (l.reserve > 0 && l.total - l.paid === l.reserve ? l.reserve : 0), 0);
  if (keepAll > 0 && total - paid === keepAll) body.push(pair("走賣貨便結帳", `NT$ ${nt(keepAll)}`, { weight: "bold" }, { weight: "bold", color: ROSE, size: "md" }));
  else if (total > paid) body.push(pair("還要轉", `NT$ ${nt(total - paid)}`, { weight: "bold" }, { weight: "bold", color: ROSE, size: "md" }));
  return bubble("記好了", `${catName}｜${lines.length} 個代購`, body, [linkBtn("復原", { type: "postback", data: `undo|${undoKey}`, displayText: "復原" }), linkBtn("打開 APP 看", { type: "uri", uri: url })]);
}

function summary(catName: string, lines: ResolvedLine[], picks: Record<string, string>) {
  const out = [`記好了：${catName}`];
  let total = 0;
  let paid = 0;
  lines.forEach((l, li) => {
    out.push("", l.agent);
    out.push(
      l.items
        .map((it, ii) => {
          const nm = picks[`${li}-${ii}`] && picks[`${li}-${ii}`] !== "new" ? (it.candidates.find((c) => c.id === picks[`${li}-${ii}`])?.name ?? it.text) : (it.productName ?? `${it.text}（新）`);
          return `${nm}${it.qty > 1 ? `×${it.qty}` : ""}${it.mark === "koca" ? "（KOCA 上架）" : it.mark === "myship" ? "（賣貨便上架）" : it.mark === "sold" ? "（已賣）" : ""}`;
        })
        .join("、"),
    );
    const d = l.total - l.paid;
    if (l.reserve > 0 && d === l.reserve) out.push(`應付 ${nt(l.total)}　已轉 ${nt(l.paid)}　留 ${nt(d)} 走賣貨便結帳${l.need2 ? "　需二補" : ""}`);
    else out.push(l.total === 0 ? `已轉 ${nt(l.paid)}（還沒有單價，算不出還要轉多少）` : `應付 ${nt(l.total)}　已轉 ${nt(l.paid)}　${d > 0 ? `還要轉 ${nt(d)}` : d < 0 ? `多轉 ${nt(-d)}` : "付清"}${l.need2 ? "　需二補" : ""}`);
    for (const w of l.warnings) out.push(`注意：${w}`);
    total += l.total;
    paid += l.paid;
  });
  if (lines.length > 1) out.push("", `合計 應付 ${nt(total)}　已轉 ${nt(paid)}${total > paid ? `　還要轉 ${nt(total - paid)}` : ""}`);
  return out.join("\n");
}

// ── 查庫存（只看自己的） ──

type Char = Awaited<ReturnType<typeof ledgerView>>["chars"][number];
/** 缺貨：客人訂了，現有＋一定到也不夠給的 */
const short = (c: Char) => Math.max(0, -c.left);
const charLine = (c: Char) => `${c.name} 庫存${Math.max(0, c.left)}・客訂${c.demand}${short(c) ? `・缺貨${short(c)}` : ""}・未確認${c.unsure}${detail(c) ? `（${detail(c)}）` : ""}`;

/** 角色名稱去掉前面的系列名（「ANA小桃 吊娃」→「小桃 吊娃」），卡片才不會擠 */
function shortName(name: string, series: string) {
  const n = name.trim();
  for (const p of [series, series.replace(/\s*[(（].*?[)）]\s*/g, " ").trim(), series.split(/\s+/)[0]]) {
    if (p && p.length >= 2 && n.toLowerCase().startsWith(p.toLowerCase()) && n.length > p.length + 1) return n.slice(p.length).trim();
  }
  return n;
}

/** 一個角色的小字：在哪個平台賣了幾隻（KOCA 2 / 賣貨便 2） */
const detail = (x: Char) =>
  Object.entries(x.soldBy)
    .sort((a, b) => b[1] - a[1])
    .map(([ch, n]) => `${ch} ${n}`)
    .join(" / ");

/** 要列出來的：庫存、客訂、未確認其中有一個不是 0 */
const shown = (x: Char) => x.left > 0 || x.demand > 0 || x.unsure > 0;
const num0 = (n: number, c: string = INK) => tx_(String(n), { flex: 2, align: "end", wrap: false, color: n ? c : MUTE, weight: n ? "bold" : "regular" });

/** 庫存卡：角色｜庫存｜客訂｜未確認（跟 APP 庫存頁一樣算），在哪個平台賣的寫在角色下面小字 */
function stockRows(chars0: Char[], series: string | null) {
  const chars = chars0.filter(shown);
  const head = { type: "box", layout: "horizontal", spacing: "md", ...headPad, contents: [tx_("角色", { flex: 5, size: "xxs", color: MUTE }), ...["庫存", "客訂", "缺貨", "未確認"].map((h) => tx_(h, { flex: 2, size: "xxs", color: MUTE, align: "end", wrap: false }))] };
  const rows = chars.map((x, i) => ({
    type: "box",
    layout: "horizontal",
    spacing: "md",
    ...zebra(i),
    contents: [
      { type: "box", layout: "vertical", flex: 5, contents: [tx_(series ? shortName(x.name, series) : x.name), ...(detail(x) ? [tx_(detail(x), { size: "xxs", color: MUTE })] : [])] },
      num0(Math.max(0, x.left)),
      num0(x.demand, ROSE),
      num0(short(x), BAD),
      num0(x.unsure, WARN),
    ],
  }));
  return [
    head,
    sep("sm"),
    ...rows.slice(0, 30),
    ...(rows.length > 30 ? [tx_(`……還有 ${rows.length - 30} 個角色，打開 APP 看`, { size: "xs", color: MUTE })] : []),
    tx_("缺貨＝客人訂了，現有加一定到的也不夠給；未確認＝跟代購訂了，代購還沒說買到沒", { size: "xxs", color: MUTE, margin: "md", wrap: true }),
  ];
}

const sum = (cs: Char[], f: (c: Char) => number) => cs.reduce((a, c) => a + f(c), 0);
const totalsLine = (cs: Char[]) => `庫存 ${sum(cs, (c) => Math.max(0, c.left))}・客訂 ${sum(cs, (c) => c.demand)}${sum(cs, short) ? `・缺貨 ${sum(cs, short)}` : ""}・未確認 ${sum(cs, (c) => c.unsure)}`;

async function seriesBlock(t: Tx, owner: string, c: Cat) {
  const v = await ledgerView(t, { categoryId: c.id, owner });
  const chars = v.chars;
  const left = sum(chars, (x) => Math.max(0, x.left));
  const head = `【${c.name}】${totalsLine(chars)}${v.totals.due > 0 ? `　還要轉 ${nt(v.totals.due)}` : ""}`;
  const body: Record<string, unknown>[] = [tx_(totalsLine(chars), { size: "xs", color: INK, weight: "bold" }), sep("sm")];
  const any = chars.some(shown);
  body.push(...(any ? stockRows(chars, c.name) : [tx_("沒有庫存了", { color: MUTE })]));
  if (v.totals.due > 0) {
    body.push(sep());
    body.push(pair(`還要轉：${v.totals.dueAgents.join("、")}`, `NT$ ${nt(v.totals.due)}`, { size: "xs", color: MUTE }, { weight: "bold", color: ROSE }));
  }
  const card = bubble("庫存", `${c.name}｜庫存 ${left}`, body);
  return { text: [head, ...chars.filter(shown).map(charLine)].join("\n"), left, any, card };
}

async function stock(t: Tx, owner: string, q: string, page: number, catId?: string): Promise<BotMessage[]> {
  const mine = await myCats(t, owner);
  if (!mine.length) return [{ text: "你還沒有記過採購。" }];
  if (catId) {
    const c = mine.find((x) => x.id === catId) ?? (await t.category.findUnique({ where: { id: catId }, select: { id: true, name: true } }));
    if (!c) return [{ text: "找不到這個系列。" }];
    const b = await seriesBlock(t, owner, c);
    return [{ text: b.text, flex: b.card }];
  }
  if (!q) {
    // 全部系列，一次 4 個
    // 沒有庫存的系列不列
    const all = [];
    for (const c of mine) {
      const b = await seriesBlock(t, owner, c);
      if (b.any) all.push(b);
    }
    if (!all.length) return [{ text: "目前都沒有庫存。" }];
    const blocks = all.slice(page * PAGE, page * PAGE + PAGE);
    const more = all.length > (page + 1) * PAGE;
    return [{ text: `${blocks.map((b) => b.text).join("\n\n")}${more ? `\n\n（還有 ${all.length - (page + 1) * PAGE} 個系列）` : ""}`, flex: { type: "carousel", contents: blocks.map((b) => b.card) }, quick: more ? [{ label: "看更多系列", data: `stock|p|${page + 1}` }] : undefined }];
  }
  // 「庫存 系列」或「庫存 角色」或「庫存 系列 角色」
  const hit = matchCats(mine, q);
  if (hit.length === 1) {
    const b = await seriesBlock(t, owner, hit[0]);
    return [{ text: b.text, flex: b.card }];
  }
  if (hit.length > 1) return [{ text: `「${q}」對到好幾個系列，看哪一個？`, quick: hit.slice(0, 13).map((c) => ({ label: c.name, data: `stock|c|${c.id}` })) }];
  const parts = q.split(/\s+/);
  let scope = mine;
  let who = q;
  if (parts.length > 1) {
    const h = matchCats(mine, parts.slice(0, -1).join(" "));
    if (h.length) {
      scope = h;
      who = parts[parts.length - 1];
    }
  }
  const k = normalizeKey(who);
  const out: string[] = [];
  const body: Record<string, unknown>[] = [];
  for (const c of scope) {
    const v = await ledgerView(t, { categoryId: c.id, owner });
    const hits = v.chars.filter((x) => k && normalizeKey(x.name).includes(k) && shown(x));
    if (!hits.length) continue;
    if (body.length) body.push(sep("lg"));
    body.push(tx_(c.name, { size: "xs", color: MUTE, weight: "bold" }));
    for (const x of hits) out.push(`${c.name}：${charLine(x)}`);
    body.push(...stockRows(hits, c.name));
  }
  if (!out.length) return [{ text: `「${q}」沒有庫存，或找不到。可以傳「庫存」看全部。` }];
  return [{ text: `「${who}」\n${out.join("\n")}`, flex: bubble("庫存", `「${who}」`, body) }];
}

// ── 沒買到、退款 ──

function moneyBody(m: { total: number; paid: number; due: number; owed: number }) {
  const out: Record<string, unknown>[] = [sep("lg"), pair("應付（扣掉沒買到的）", `NT$ ${nt(m.total)}`), pair("已轉（扣掉退回的）", `NT$ ${nt(m.paid)}`)];
  if (m.owed > 0) out.push(pair("代購要退你", `NT$ ${nt(m.owed)}`, { weight: "bold" }, { weight: "bold", color: WARN, size: "md" }));
  else if (m.due > 0) out.push(pair("還要轉", `NT$ ${nt(m.due)}`, { weight: "bold" }, { weight: "bold", color: ROSE, size: "md" }));
  else out.push(pair("付清", "", { weight: "bold", color: GOOD }));
  return out;
}
const moneyText = (m: { total: number; paid: number; due: number; owed: number }) => `應付 ${nt(m.total)}　已轉 ${nt(m.paid)}　${m.owed > 0 ? `代購要退 ${nt(m.owed)}` : m.due > 0 ? `還要轉 ${nt(m.due)}` : "付清"}`;

const JPSHIP = /^(.*?)\s*(?:日本)?(?:境內|國內|日本)運費?\s*(?:改成|改|是|=|：|:)?\s*[$＄]?\s*([\d,]+)\s*元?$/;
async function tryJpShip(t: Tx, ev: BotEvent, owner: string, text: string, appUrl: string): Promise<BotMessage[] | null> {
  const m = JPSHIP.exec(text.trim().replace(/\s*\n\s*/g, " "));
  if (!m || !m[1].trim()) return null;
  const toks = m[1].trim().split(/\s+/);
  const mine = await myCats(t, owner);
  let catId: string | null = null;
  let agentTok = toks[toks.length - 1];
  if (toks.length >= 2) {
    const hit = matchCats(mine, toks.slice(0, -1).join(" "));
    if (hit.length === 1) catId = hit[0].id;
    else {
      // 系列寫在後面：「星願 和服 境內運50」
      const hit2 = matchCats(mine, toks.slice(1).join(" "));
      if (hit2.length === 1) {
        catId = hit2[0].id;
        agentTok = toks[0];
      }
    }
  } else {
    const last = await getJson<{ catId: string; agent: string | null }>(t, `linebot:lastcat:${ev.lineUserId}`);
    if (last?.agent && normalizeKey(last.agent).includes(normalizeKey(agentTok))) catId = last.catId;
  }
  const agent = await agentOf(t, agentTok, { owner });
  const amount = Number(m[2].replace(/,/g, ""));
  const r = await setJpShip(t, BOT, { owner, agent, categoryId: catId, amount });
  const key = randomBytes(6).toString("hex");
  await putJson(t, `linebot:undo:${key}`, { kind: "jpship", jp: { addedId: r.addedId, removed: r.removed }, batchIds: [], orderIds: [], lineUserId: ev.lineUserId, owner });
  const cat = catId ? mine.find((c) => c.id === catId)?.name : null;
  const body: Record<string, unknown>[] = [pair("日本境內運費", r.before ? `${nt(r.before)} → ${nt(amount)}` : `新加 ${nt(amount)}`, { weight: "bold" }, { weight: "bold" })];
  // 這幾團所有的費用列出來，金額對不上時看得出是哪一筆
  const others = r.costs.filter((c) => c.kind !== "JP_DOMESTIC_SHIPPING");
  if (others.length) {
    body.push(tx_("其他費用（照舊）", { size: "xs", color: MUTE, weight: "bold", margin: "md" }));
    for (const c of others) body.push(pair(costKind[c.kind] ?? c.kind, `${c.currency === "JPY" ? "¥" : ""}${nt(c.amount)}`, { size: "sm", color: MUTE }, { color: MUTE }));
  }
  body.push(...moneyBody(r.money));
  return [{ text: `日本境內運費：${agent}${cat ? ` ${cat}` : ""} ${r.before ? `${nt(r.before)} → ` : ""}${nt(amount)}\n${moneyText(r.money)}`, flex: bubble(`境內運費・${cat ?? ""}`, agent, body, [linkBtn("復原", { type: "postback", data: `undo|${key}`, displayText: "復原" }), linkBtn("打開 APP 看", { type: "uri", uri: `${appUrl}/ledger${catId ? `?cat=${catId}` : ""}` })]) }];
}

async function cutItems(t: Tx, ev: BotEvent, owner: string, agent0: string, toks: string[], appUrl: string): Promise<BotMessage[]> {
  const agent = await agentOf(t, agent0, { owner });
  const items = toks.map((x) => {
    const m = /^(.+?)\*(\d+)$/.exec(x);
    return m ? { text: m[1], qty: Number(m[2]) } : { text: x, qty: null };
  });
  const r = await cutLedger(t, BOT, { owner, agent, items });
  return [await cutCard(t, ev, owner, agent, r, appUrl)];
}

const ALLMISS = /(全部|通通|整團|全都|都|全)\s*(沒有?買到|沒有?搶到|未買到|未購得|被砍單?|砍單|砍掉|砍了|沒中)/;
async function tryCutAll(t: Tx, ev: BotEvent, owner: string, text: string, appUrl: string): Promise<BotMessage[] | null> {
  const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!lines.length || lines.length > 3 || /\d{2,}|[*＊+＋]/.test(text) || !ALLMISS.test(text)) return null;
  const mine = await myCats(t, owner);
  const all = await activeCats(t);
  // 拿掉「全部沒買到」，剩下的是系列、代購（一行一個，或同一行用空白分開）
  const rest = lines.map((l) => l.replace(ALLMISS, " ").replace(/[，,。！!]/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean);
  if (!rest.length) return null;
  let catIds: string[] | null = null;
  let agentText = "";
  for (const l of rest) {
    const h: Cat[] = catIds ? [] : matchCats(mine.length ? mine : all, l);
    if (h.length === 1 && rest.length > 1) catIds = [h[0].id];
    else agentText = agentText ? `${agentText} ${l}` : l;
  }
  if (!agentText) return null;
  const agent = await agentOf(t, agentText, { owner });
  const cats = catIds ?? mine.map((c) => c.id);
  const out: BotMessage[] = [];
  for (const catId of cats) {
    const v = await ledgerView(t, { categoryId: catId, owner });
    const items = v.rows.filter((r) => normalizeKey(r.agent) === normalizeKey(agent)).flatMap((r) => r.items.map((i) => ({ text: i.name, qty: i.qty })));
    if (!items.length) continue;
    const merged = [...items.reduce((m, i) => m.set(i.text, (m.get(i.text) ?? 0) + i.qty), new Map<string, number>())].map(([text, qty]) => ({ text, qty }));
    out.push(await cutCard(t, ev, owner, agent, await cutLedger(t, BOT, { owner, agent, items: merged, categoryId: catId }), appUrl));
  }
  if (!out.length) return [{ text: `${agent}${catIds ? `在「${mine.find((c) => c.id === catIds![0])?.name ?? ""}」` : ""}沒有還沒砍的商品。` }];
  return out.slice(0, 5);
}

async function cutCard(t: Tx, ev: BotEvent, owner: string, agent: string, r: Awaited<ReturnType<typeof cutLedger>>, appUrl: string): Promise<BotMessage> {
  const key = randomBytes(6).toString("hex");
  await putJson(t, `linebot:undo:${key}`, { kind: "cut", batchIds: [], orderIds: [], done: r.done.map((d) => ({ batchItemId: d.batchItemId, qty: d.qty })), lineUserId: ev.lineUserId, owner });
  const body: Record<string, unknown>[] = [...r.done.map((d) => pair(`${d.name} × ${d.qty}`, "沒買到", { decoration: "line-through", color: MUTE }, { color: BAD })), ...moneyBody(r.money)];
  const cat = r.done[0]?.categoryId;
  const text = `砍單：${agent}\n${r.done.map((d) => `${d.name}×${d.qty} 沒買到`).join("\n")}\n${moneyText(r.money)}`;
  return { text, flex: bubble("沒買到（砍單）", agent, body, [linkBtn("復原", { type: "postback", data: `undo|${key}`, displayText: "復原" }), linkBtn("打開 APP 看", { type: "uri", uri: `${appUrl}/ledger${cat ? `?cat=${cat}` : ""}` })]) };
}

async function refund(t: Tx, ev: BotEvent, owner: string, agent0: string, amount: number, appUrl: string): Promise<BotMessage[]> {
  const agent = await agentOf(t, agent0, { owner });
  const r = await refundLedger(t, BOT, { owner, agent, amount });
  const key = randomBytes(6).toString("hex");
  await putJson(t, `linebot:undo:${key}`, { kind: "refund", batchIds: [], orderIds: [], parts: r.parts, lineUserId: ev.lineUserId, owner });
  const body: Record<string, unknown>[] = [pair("代購退回", `NT$ ${nt(amount)}`, { weight: "bold" }, { weight: "bold" }), ...moneyBody(r.money)];
  const text = `退款：${r.agent} 退回 ${nt(amount)}\n${moneyText(r.money)}`;
  return [{ text, flex: bubble("代購退款", r.agent, body, [linkBtn("復原", { type: "postback", data: `undo|${key}`, displayText: "復原" }), linkBtn("打開 APP 看", { type: "uri", uri: `${appUrl}/ledger` })]) }];
}

// ── 跟代購對完：砍沒買到的、其餘匯款、留一點走賣貨便 ──
const REST = /(其餘|其他|其它|剩下|剩餘|剩的)(的)?(都)?(已|有)?(匯款|轉帳|付款|匯|轉|付)/;
const RESERVE = /(?:留|尾款|剩)\s*([\d,]+)\s*元?\s*(?:走|用)?\s*(賣貨便|運費)?/;
// 「已付清」「付清3165」「結清」：付清（有寫金額就付那個金額）
const PAYALL = /(已付清|已經付清|付清|已結清|結清)\s*([\d,]+)?\s*元?/;
const PAYNUM = /(?:已|有)?(?:匯款?|轉帳?|付款?|付了|轉了|匯了)\s*([\d,]+)\s*元?/;
const ALLCUT = /(全部砍掉|全部砍|全砍|都砍了|都砍)/;

async function trySettle(t: Tx, ev: BotEvent, owner: string, text: string, rules: LedgerRules, appUrl: string): Promise<BotMessage[] | null> {
  const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!lines.length || lines.length > 8) return null;
  const mine = await myCats(t, owner);
  let catId: string | null = null;
  let body = lines;
  if (lines.length >= 2) {
    const h = matchCats(mine, lines[0]);
    if (h.length === 1) {
      catId = h[0].id;
      body = lines.slice(1);
    }
  }
  const CUTX = new RegExp(`(${ALLCUT.source.slice(1, -1)}|${alt(rules.cut)})`);
  // 先把每一行拆好：代購、系列（同一行寫在代購前後都可以）、砍哪些、付多少、尾款
  type Plan = { agent: string; catId: string | null; cuts: { text: string; qty: number | null }[]; payRest: boolean; payAmount: number | null; reserve: number; note: string | null; confirm: boolean; extra2: number; skipped: string[] };
  const plans: Plan[] = [];
  for (const line of body) {
    let words = line.split(/[\s，,。；;]+/).filter(Boolean);
    if (!words.length) return null;
    // 沒寫代購（「已轉3433 留20賣貨便」）：用剛剛記的那個代購、那個系列
    const isClause = (w: string) => RESERVE.test(w) || PAYALL.test(w) || REST.test(w) || PAYNUM.test(w) || ALLCUT.test(w) || /^(?:需)?二補\s*\d/.test(w);
    let lineCat0 = catId;
    if (isClause(words[0])) {
      const last = await getJson<{ catId: string; agent: string | null }>(t, `linebot:lastcat:${ev.lineUserId}`);
      if (!last?.agent) return [{ text: "要寫是哪個代購，例：小芷 已轉3433 留20賣貨便" }];
      words = [last.agent, ...words];
      lineCat0 = lineCat0 ?? last.catId;
    }
    // 「診所小芷 已轉…」系列跟代購黏在一起：拆開
    if (!lineCat0 && !mine.some((x) => normalizeKey(x.name) === normalizeKey(words[0]))) {
      const w = normalizeKey(words[0]);
      const c = mine.filter((x) => normalizeKey(x.name).length >= 2 && w.startsWith(normalizeKey(x.name)) && w.length > normalizeKey(x.name).length).sort((a, b) => b.name.length - a.name.length)[0];
      if (c) {
        lineCat0 = c.id;
        words = [words[0].slice(words[0].length - (w.length - normalizeKey(c.name).length)), ...words.slice(1)];
      }
    }
    if (words.length < 2) return null;
    let agent = words[0];
    let lineCat = lineCat0;
    let rest = words.slice(1);
    // 「星願 ANA 已付清…」「ANA 星願 已付清…」：哪一個是系列
    if (!lineCat) {
      const h1 = matchCats(mine, words[1]);
      const h0 = matchCats(mine, words[0]);
      if (h1.length === 1 && !h0.length) {
        lineCat = h1[0].id;
        rest = words.slice(2);
      } else if (h0.length === 1 && !h1.length && words.length >= 3) {
        lineCat = h0[0].id;
        agent = words[1];
        rest = words.slice(2);
      }
    }
    const plan: Plan = { agent, catId: lineCat, cuts: [], payRest: false, payAmount: null, reserve: 0, note: null, confirm: false, extra2: 0, skipped: [] };
    let pend: string[] = [];
    let hasKey = false;
    for (let c of rest) {
      // 「二補150」：代購通知的二補金額
      const e2 = /^(?:需)?二補\s*([\d,]+)\s*元?$/.exec(c);
      if (e2) {
        plan.extra2 += Number(e2[1].replace(/,/g, ""));
        hasKey = true;
        continue;
      }
      const r = RESERVE.exec(c);
      if (r) {
        plan.reserve += Number(r[1].replace(/,/g, ""));
        plan.note = r[2] ?? "賣貨便";
        hasKey = true;
        c = c.replace(RESERVE, "").trim();
        if (!c) continue;
      }
      const pa = PAYALL.exec(c);
      if (pa) {
        if (pa[2]) plan.payAmount = Number(pa[2].replace(/,/g, ""));
        else plan.payRest = true;
        plan.confirm = true;
        hasKey = true;
        continue;
      }
      if (REST.test(c)) {
        plan.payRest = true;
        plan.confirm = true;
        hasKey = true;
        continue;
      }
      const pm = PAYNUM.exec(c);
      if (pm) {
        plan.payAmount = Number(pm[1].replace(/,/g, ""));
        hasKey = true;
        continue;
      }
      if (CUTX.test(c)) {
        for (const seg of [...pend, ...c.replace(CUTX, " ").split(/[+＋、]/)]) {
          const x = seg.trim();
          if (!x) continue;
          const m = /^(.+?)\s*\*\s*(\d+)$/.exec(x);
          plan.cuts.push(m ? { text: m[1], qty: Number(m[2]) } : { text: x, qty: null });
        }
        pend = [];
        if (ALLCUT.test(c)) {
          plan.confirm = true;
          hasKey = true;
        }
        continue;
      }
      pend.push(c);
    }
    // 只有砍單（沒買到）交給「沒買到」；寫了角色又寫已轉的是新的採購，不是對帳
    if (!hasKey) return null;
    if (pend.length && !plan.cuts.length && plan.payAmount != null && !plan.payRest) return null;
    plan.skipped = pend;
    plans.push(plan);
  }
  if (!plans.length) return null;
  // 先把每一行的代購都認好（沒打全名的先問），全部認得了才開始記
  for (const pl of plans) pl.agent = await agentOf(t, pl.agent, { owner, newAgents: ev.newAgents });
  // 沒寫系列、這個代購在好幾個系列都還有錢沒轉：先問是哪個系列（不然錢會分到別的系列）
  if (plans.length === 1 && !plans[0].catId && !ev.allSeries && (plans[0].payAmount != null || plans[0].payRest)) {
    const ak = normalizeKey(plans[0].agent);
    const bs = (await t.purchaseBatch.findMany({ where: { orderedById: owner, status: { not: "CANCELLED" } }, select: { id: true, categoryId: true, supplier: true, supplierRef: { select: { name: true } } } })).filter((b) => normalizeKey(b.supplierRef?.name ?? b.supplier ?? "") === ak);
    const { batchPaySummary } = await import("./batch-ops");
    const pay = await batchPaySummary(t, bs.map((b) => b.id));
    const cids = [...new Set(bs.filter((b) => (pay.get(b.id)?.dueTwd ?? 0) > 0).map((b) => b.categoryId).filter((x): x is string => !!x))];
    if (cids.length > 1) {
      const names = mine.filter((c) => cids.includes(c.id));
      await putJson(t, `linebot:seriesfix:${ev.lineUserId}`, { text, eventId: ev.eventId, at: Date.now() });
      return [{ text: `「${plans[0].agent}」在 ${names.length} 個系列都還有錢沒轉，這筆是哪個系列的？（下次在代購後面寫系列就不用選）`, quick: [...names.slice(0, 11).map((c) => ({ label: c.name, data: `sfix|${c.id}` })), { label: "全部系列一起", data: "sfix|all" }] }];
    }
  }
  const settles: { done: { batchItemId: string; qty: number }[]; payIds: string[]; confirmed?: { id: string; from: number }[]; costIds?: string[] }[] = [];
  const cards: { agent: string; series: string; body: Record<string, unknown>[] }[] = [];
  const texts: string[] = [];
  let cat: string | null = catId;
  for (const [i, plan] of plans.entries()) {
    const { agent, cuts, payRest, payAmount, reserve, note, skipped } = plan;
    const r = await settleLedger(t, BOT, { owner, agent, categoryId: plan.catId, cuts, payRest, payAmount, reserve, reserveNote: note, confirm: plan.confirm, extra2: plan.extra2, idemKey: `${ev.eventId}:${i}` });
    cat = cat ?? r.categoryId;
    // 記住剛剛是哪個代購、哪個系列：下一句只打「已轉…」也知道是誰
    await putJson(t, `linebot:lastcat:${ev.lineUserId}`, { catId: plan.catId ?? r.categoryId, agent: r.agent });
    settles.push({ done: r.done.map((d) => ({ batchItemId: d.batchItemId, qty: d.qty })), payIds: r.payIds, confirmed: r.confirmed, costIds: r.costIds });
    const m = r.money;
    // 已買到／未買到／應付、已轉帳／應付賣貨便（或還要轉、代購要退、付清）
    const b: Record<string, unknown>[] = [tx_("已買到", { size: "xs", color: MUTE, weight: "bold" })];
    for (const k of r.bought) b.push(pair(`${k.name} × ${k.qty}`, k.price != null ? nt(k.price * k.qty) : "沒單價"));
    if (!r.bought.length) b.push(tx_("（都沒買到）", { color: MUTE }));
    if (r.done.length) {
      b.push(sep());
      b.push(tx_("未買到", { size: "xs", color: MUTE, weight: "bold" }));
      for (const d of r.done) b.push(pair(`${d.name} × ${d.qty}`, "砍單", { decoration: "line-through", color: MUTE }, { color: BAD }));
    }
    b.push(sep("lg"));
    if (plan.extra2) b.push(pair("這次加上二補", `NT$ ${nt(plan.extra2)}`, { color: WARN }, { color: WARN }));
    b.push(pair("應付", `NT$ ${nt(m.total)}`, { weight: "bold" }, { weight: "bold" }));
    b.push(pair(r.paid ? `已轉帳（這次 ${nt(r.paid)}）` : "已轉帳", `NT$ ${nt(m.paid)}`));
    b.push(sep("lg"));
    if (m.owed > 0) b.push(pair("代購要退你", `NT$ ${nt(m.owed)}`, { weight: "bold" }, { weight: "bold", color: WARN, size: "md" }));
    else if (m.due > 0) b.push(pair(note && m.due === reserve ? `應付${note}` : "還要轉", `NT$ ${nt(m.due)}`, { weight: "bold" }, { weight: "bold", color: ROSE, size: "md" }));
    else b.push(pair("付清", "", { weight: "bold", color: GOOD }));
    if (skipped.length) b.push({ type: "box", layout: "vertical", backgroundColor: "#F6F0E9", cornerRadius: "8px", paddingAll: "8px", contents: [tx_(`看不懂、沒處理：${skipped.join("、")}`, { size: "xs" })] });
    const seriesName = r.catIds.map((id) => mine.find((c) => c.id === id)?.name).filter(Boolean).join("、");
    texts.push(`${r.agent}（${seriesName}）\n已買到：${r.bought.map((k) => `${k.name}×${k.qty}`).join("、") || "無"}${r.done.length ? `\n未買到：${r.done.map((d) => `${d.name}×${d.qty}`).join("、")}` : ""}\n應付 ${nt(m.total)}\n已轉帳 ${nt(m.paid)}${m.owed > 0 ? `\n代購要退 ${nt(m.owed)}` : m.due > 0 ? `\n${note && m.due === reserve ? `應付${note}` : "還要轉"} ${nt(m.due)}` : "\n付清"}`);
    cards.push({ agent: r.agent, series: seriesName, body: b });
  }
  const key = randomBytes(6).toString("hex");
  await putJson(t, `linebot:undo:${key}`, { kind: "settle", batchIds: [], orderIds: [], settles, lineUserId: ev.lineUserId, owner });
  const url = `${appUrl}/ledger${cat ? `?cat=${cat}` : ""}`;
  const footer = [linkBtn("復原", { type: "postback", data: `undo|${key}`, displayText: "復原" }), linkBtn("打開 APP 看", { type: "uri", uri: url })];
  // 標題寫系列，一眼看得出這筆錢算在哪個系列
  const bubbles = cards.map((c) => bubble(`對完了・${c.series || "系列"}`, c.agent, c.body, footer));
  return [{ text: texts.join("\n"), flex: bubbles.length === 1 ? bubbles[0] : { type: "carousel", contents: bubbles } }];
}

// ── 直接說哪幾隻賣掉／上架／下架（不用寫代購） ──
// 兩種寫法都可以：「大佛兔兔*2+繡球花兔兔*1 koca賣出 780」「賣 鎌倉吉伊大佛 *1 $900 koca」
const VERB_END = /(賣出|賣掉|售出|已賣|賣了|上架|下架|收回)\s*(?:@|\$|每隻|一隻)?\s*([\d,]+)?\s*元?\s*$/;
const VERB_HEAD = /^(賣出|賣掉|售出|賣(?!貨便)|上架|下架|收回)\s*/;
type SellLine = { to: Status; ch: Channel | null; price: number | null; items: { text: string; qty: number }[] };
type Channel = "KOCA" | "賣貨便";

function parseSell(line0: string): SellLine | null {
  let line = line0.replace(/＄/g, "$").replace(/ＫＯＣＡ/gi, "KOCA").trim();
  let verb: string | null = null;
  let price: number | null = null;
  const h = VERB_HEAD.exec(line);
  if (h) {
    verb = h[1];
    line = line.slice(h[0].length);
  } else {
    // 平台寫在動作前面：「koca賣出」
    const e = new RegExp(`\\s*(koca|賣貨便)?\\s*${VERB_END.source}`, "i").exec(line);
    if (!e) return null;
    verb = e[2];
    if (e[3]) price = Number(e[3].replace(/,/g, ""));
    line = line.slice(0, e.index) + (e[1] ? ` ${e[1]}` : "");
  }
  let ch: Channel | null = null;
  line = line.replace(/koca|賣貨便/gi, (x) => {
    ch = /賣貨便/.test(x) ? "賣貨便" : "KOCA";
    return " ";
  });
  const pm = /(?:\$|@|每隻|一隻)\s*([\d,]+)\s*元?|([\d,]+)\s*元/.exec(line);
  if (pm) {
    price = Number((pm[1] ?? pm[2]).replace(/,/g, ""));
    line = line.replace(pm[0], " ");
  }
  const items = line
    .replace(/\s*[*×]\s*(\d+)/g, "*$1")
    .split(/[+＋、,，\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const q = /^(.+?)\*(\d+)$/.exec(x);
      return q ? { text: q[1], qty: Number(q[2]) } : { text: x, qty: 1 };
    })
    .filter((x) => !/^\*?\d+$/.test(x.text));
  const to: Status = /上架/.test(verb) ? (ch === "賣貨便" ? "myship" : "koca") : /下架|收回/.test(verb) ? "hand" : "sold";
  return { to, ch, price, items };
}

async function trySell(t: Tx, ev: BotEvent, owner: string, text: string, appUrl: string): Promise<BotMessage[] | null> {
  const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!lines.length || lines.length > 8) return null;
  let catId: string | null = null;
  let catName: string | null = null;
  let body = lines;
  if (lines.length >= 2 && !parseSell(lines[0])) {
    const h = matchCats(await myCats(t, owner), lines[0]);
    if (h.length !== 1) return null;
    catId = h[0].id;
    catName = h[0].name;
    body = lines.slice(1);
  }
  const parsed = body.map(parseSell);
  if (!parsed.every(Boolean)) return null;
  const all: { name: string; qty: number; productId: string; label: string; to: Status; price: number | null; ch: Channel | null }[] = [];
  const snaps: Parameters<typeof unmarkLedger>[3] = [];
  for (const p of parsed as SellLine[]) {
    if (!p.items.length) return [{ text: "要寫哪幾隻，例：賣 鎌倉吉伊大佛 *1 $900 koca" }];
    const r = await markLedger(t, BOT, { owner, categoryId: catId, items: p.items, to: p.to, channel: p.ch, price: p.price });
    catId = catId ?? r.categoryId;
    snaps.push(...r.snaps);
    const label = p.to === "sold" ? `${p.ch ?? "KOCA"} 賣出` : p.to === "hand" ? "下架（在手上）" : `${p.ch ?? "KOCA"} 上架`;
    for (const d of r.done) all.push({ ...d, label, to: p.to, price: p.price, ch: p.ch });
  }
  const key = randomBytes(6).toString("hex");
  await putJson(t, `linebot:undo:${key}`, { kind: "mark", batchIds: [], orderIds: [], snaps, lineUserId: ev.lineUserId, owner });
  // 改完後這幾隻的庫存；賣出的算成本、賺多少（成本＝預購平均成本，跟系列頁一樣）
  const v = catId ? await ledgerView(t, { categoryId: catId, owner }) : null;
  const sp = catId ? (await seriesProfit(t, catId, { owner })).rows : null;
  const fees = await getPlatformFees(t);
  const prices = new Map((await t.product.findMany({ where: { id: { in: all.map((d) => d.productId) } }, select: { id: true, salePriceTwd: true } })).map((p) => [p.id, p.salePriceTwd]));
  const cn = catName ?? (catId ? ((await t.category.findUnique({ where: { id: catId }, select: { name: true } }))?.name ?? "") : "");
  const b: Record<string, unknown>[] = [];
  const texts: string[] = [];
  for (const [i, d] of all.entries()) {
    if (i > 0) b.push(sep("lg"));
    const c = v?.chars.find((x) => x.productId === d.productId);
    b.push(pair(`${d.name} × ${d.qty}`, d.label, { weight: "bold" }, { color: ROSE, weight: "bold" }));
    const line = [`${d.name}×${d.qty} ${d.label}`];
    if (d.to === "sold") {
      const unit = d.price ?? prices.get(d.productId) ?? null;
      const avg = sp?.get(d.productId)?.avg ?? null;
      const pct = fees[d.ch ?? "KOCA"] ?? 0;
      if (unit != null) b.push(pair("賣", `NT$ ${nt(unit * d.qty)}`));
      // 每團收的價錢不一樣：用平均成本（跟系列頁的預購平均成本一樣）
      if (avg != null) b.push(pair(`成本（平均一隻 ${nt(Math.round(avg))}）`, `NT$ ${nt(Math.round(avg * d.qty))}`));
      const fee = unit != null && pct ? Math.round((unit * d.qty * pct) / 100) : 0;
      if (fee) b.push(pair(`平台抽成 ${pct}%`, `NT$ ${nt(fee)}`));
      if (unit != null && avg != null) {
        const profit = Math.round(unit * d.qty - avg * d.qty - fee);
        b.push(pair("賺", `NT$ ${nt(profit)}`, { weight: "bold" }, { weight: "bold", color: profit >= 0 ? GOOD : BAD, size: "md" }));
        line.push(`成本${nt(Math.round(avg * d.qty))}（平均一隻 ${nt(Math.round(avg))}） 賺${nt(profit)}`);
      } else if (avg == null) b.push(tx_("成本還算不出來（沒有單價）", { size: "xs", color: MUTE }));
      else b.push(tx_("沒有售價：後面加 $900 這種寫法", { size: "xs", color: MUTE }));
    }
    if (c) {
      b.push(tx_(`庫存 ${c.left}　客訂 ${c.demand}　未確認 ${c.unsure}`, { size: "xs", color: MUTE, margin: "sm" }));
      line.push(`庫存${c.left} 客訂${c.demand} 未確認${c.unsure}`);
    }
    texts.push(line.join("；"));
  }
  const url = `${appUrl}/ledger${catId ? `?cat=${catId}` : ""}`;
  const head = all.every((d) => d.label === all[0].label) ? all[0].label : "改好了";
  // 改完後這系列全部的庫存一起給（避免超賣）
  const stockMsg: BotMessage[] = catId ? [await (async () => {
    const sb = await seriesBlock(t, owner, { id: catId!, name: cn });
    return { text: sb.text, flex: sb.card };
  })()] : [];
  return [
    {
      text: texts.join("\n"),
      flex: bubble(head, cn || "改好了", b, [linkBtn("復原", { type: "postback", data: `undo|${key}`, displayText: "復原" }), linkBtn("打開 APP 看", { type: "uri", uri: url })]),
    },
    ...stockMsg.map((m, i, arr) => (i === arr.length - 1 ? { ...m, quick: [{ label: "這系列賺多少", data: `profit|${catId}` }] } : m)),
  ];
}

// ── 成本、賺多少：「鎌倉 成本」「鎌倉 賺多少」「賺多少 鎌倉」 ──
const PROFIT = /(成本\s*[&＆和跟與]?\s*賺多少|成本|賺多少|賺了多少|利潤|毛利)/;

async function profitCard(t: Tx, owner: string, c: Cat, appUrl: string): Promise<BotMessage> {
  const sp = await seriesProfit(t, c.id, { owner });
  const v = await ledgerView(t, { categoryId: c.id, owner });
  const prices = new Map((await t.product.findMany({ where: { id: { in: v.chars.map((x) => x.productId) } }, select: { id: true, salePriceTwd: true } })).map((p) => [p.id, p.salePriceTwd]));
  const part = (label: string, x: { qty: number; revenue: number; cost: number }, note = "") =>
    x.qty ? [pair(`${label} ${x.qty} 隻${note}`, `賺 NT$ ${nt(Math.round(x.revenue - x.cost))}`, {}, { weight: "bold", color: x.revenue - x.cost >= 0 ? INK : BAD }), tx_(`賣 ${nt(Math.round(x.revenue))}・成本 ${nt(Math.round(x.cost))}`, { size: "xs", color: MUTE })] : [];
  const body: Record<string, unknown>[] = [
    ...part("已出貨", sp.sold),
    ...part("客訂（還沒給）", sp.pre),
    ...part("庫存照售價賣完", sp.free, sp.free.unpriced ? `（${sp.free.unpriced} 隻沒售價不算）` : ""),
    sep("lg"),
    pair("預估總共賺", `NT$ ${nt(Math.round(sp.profit))}`, { weight: "bold" }, { weight: "bold", color: sp.profit >= 0 ? GOOD : BAD, size: "md" }),
    tx_(`已經賺到（出貨的）NT$ ${nt(Math.round(sp.actual))}`, { size: "xs", color: MUTE }),
  ];
  // 每個角色：平均成本、售價、一隻賺多少
  const rows = v.chars.filter((x) => x.bought > 0).slice(0, 20);
  if (rows.length) {
    body.push(sep("lg"));
    body.push({ type: "box", layout: "horizontal", spacing: "md", ...headPad, contents: [tx_("角色", { flex: 5, size: "xxs", color: MUTE }), ...([["平均成本", 3], ["售價", 2], ["一隻賺", 2]] as const).map(([h, f]) => tx_(h, { flex: f, size: "xxs", color: MUTE, align: "end", wrap: false }))] });
    for (const [i, x] of rows.entries()) {
      const avg = sp.rows.get(x.productId)?.avg ?? null;
      const price = prices.get(x.productId) ?? null;
      const each = avg != null && price != null ? Math.round(price - avg) : null;
      body.push({
        type: "box",
        layout: "horizontal",
        spacing: "md",
        ...zebra(i),
        contents: [tx_(shortName(x.name, c.name), { flex: 5, size: "sm" }), tx_(avg != null ? nt(Math.round(avg)) : "-", { flex: 3, align: "end", wrap: false, size: "sm" }), tx_(price != null ? nt(price) : "-", { flex: 2, align: "end", wrap: false, size: "sm" }), tx_(each != null ? nt(each) : "-", { flex: 2, align: "end", wrap: false, size: "sm", weight: "bold", color: each == null ? MUTE : each >= 0 ? GOOD : BAD })],
      });
    }
  }
  const text = `【${c.name}】預估總共賺 ${nt(Math.round(sp.profit))}（已出貨 ${sp.sold.qty} 隻、客訂 ${sp.pre.qty} 隻、庫存 ${sp.free.qty} 隻）`;
  return { text, flex: bubble("成本與賺多少", c.name, body, [linkBtn("打開 APP 看", { type: "uri", uri: `${appUrl}/categories/${c.id}` })]) };
}

async function tryProfit(t: Tx, owner: string, text: string, appUrl: string): Promise<BotMessage[] | null> {
  if (/\n/.test(text.trim()) || !PROFIT.test(text)) return null;
  const q = text.replace(PROFIT, " ").replace(/[?？]/g, "").trim();
  const mine = await myCats(t, owner);
  if (!q) return [{ text: "要看哪個系列？例：鎌倉 賺多少", quick: mine.slice(0, 12).map((c) => ({ label: c.name, data: `profit|${c.id}` })) }];
  const hit = matchCats(mine, q);
  if (!hit.length) return [{ text: `找不到「${q}」這個系列。` }];
  if (hit.length > 1) return [{ text: `「${q}」對到好幾個系列，看哪一個？`, quick: hit.slice(0, 13).map((c) => ({ label: c.name, data: `profit|${c.id}` })) }];
  return [await profitCard(t, owner, hit[0], appUrl)];
}

// ── 總結：賣了多少、賺多少、還在路上多少、代購的錢付了沒 ──

async function seriesSummary(t: Tx, owner: string, c: Cat, appUrl: string) {
  const [sp, v] = await Promise.all([seriesProfit(t, c.id, { owner }), ledgerView(t, { categoryId: c.id, owner })]);
  const ch = v.chars;
  const soldQty = sp.sold.qty + sp.pre.qty;
  const soldRev = sp.sold.revenue + sp.pre.revenue;
  const earned = Math.round(sp.sold.revenue - sp.sold.cost + sp.pre.revenue - sp.pre.cost);
  const onHand = sum(ch, (x) => x.onHand);
  const sure = sum(ch, (x) => x.sure);
  const unsure = sum(ch, (x) => x.unsure);
  const left = sum(ch, (x) => Math.max(0, x.left));
  const owed = v.rows.reduce((a, r) => a + Math.max(0, r.paid - r.total), 0);
  const x = { soldQty, soldRev, earned, shipped: sp.sold.qty, pre: sp.pre.qty, onHand, sure, unsure, left, due: v.totals.due, dueAgents: v.totals.dueAgents, owed, overAgents: v.totals.overAgents, total: v.totals.total, paid: v.totals.paid, profit: Math.round(sp.profit) };
  const head = (l: string) => tx_(l, { size: "xs", color: MUTE, weight: "bold", margin: "lg" });
  const body: Record<string, unknown>[] = [
    tx_("賣出", { size: "xs", color: MUTE, weight: "bold" }),
    pair(`${soldQty} 隻（已出貨 ${sp.sold.qty}、客訂 ${sp.pre.qty}）`, `賣 NT$ ${nt(Math.round(soldRev))}`),
    pair("賺", `NT$ ${nt(earned)}`, { weight: "bold" }, { weight: "bold", color: earned >= 0 ? GOOD : BAD, size: "md" }),
    sep(),
    head("還在路上"),
    pair("一定到（買到了、還沒寄到）", `${sure} 隻`, { size: "xs" }),
    pair("未確認（還不知道買到沒）", `${unsure} 隻`, { size: "xs" }, { color: unsure ? WARN : INK }),
    pair("手上現有", `${onHand} 隻`),
    pair("還能賣（庫存）", `${left} 隻`, { weight: "bold" }, { weight: "bold" }),
    sep(),
    head("付代購"),
    pair("應付", `NT$ ${nt(v.totals.total)}`),
    pair("已轉帳", `NT$ ${nt(v.totals.paid)}`),
  ];
  if (v.totals.due > 0) body.push(pair(`還要轉：${v.totals.dueAgents.join("、")}`, `NT$ ${nt(v.totals.due)}`, { weight: "bold" }, { weight: "bold", color: ROSE }));
  if (owed > 0) body.push(pair(`代購要退你：${v.totals.overAgents.join("、")}`, `NT$ ${nt(owed)}`, { weight: "bold" }, { weight: "bold", color: WARN }));
  if (v.totals.due <= 0 && owed <= 0) body.push(pair("付清", "", { weight: "bold", color: GOOD }));
  body.push(sep("lg"));
  body.push(pair("全部賣完預估賺", `NT$ ${nt(x.profit)}`, { size: "xs", color: MUTE }, { size: "xs", color: MUTE }));
  const text = `【${c.name}】賣出 ${soldQty} 隻、賣 ${nt(Math.round(soldRev))}、賺 ${nt(earned)}；在路上 一定到 ${sure}・未確認 ${unsure}；手上 ${onHand}、還能賣 ${left}；${v.totals.due > 0 ? `還要轉 ${nt(v.totals.due)}（${v.totals.dueAgents.join("、")}）` : owed > 0 ? `代購要退 ${nt(owed)}` : "代購都付清"}`;
  return { x, msg: { text, flex: bubble("總結", c.name, body, [linkBtn("打開 APP 看", { type: "uri", uri: `${appUrl}/categories/${c.id}` })]) } as BotMessage };
}

async function summary0(t: Tx, owner: string, q: string, appUrl: string): Promise<BotMessage[]> {
  const mine = await myCats(t, owner);
  if (!mine.length) return [{ text: "你還沒有記過採購。" }];
  if (q) {
    const hit = matchCats(mine, q);
    if (!hit.length) return [{ text: `找不到「${q}」這個系列。` }];
    if (hit.length > 1) return [{ text: `「${q}」對到好幾個系列，看哪一個？`, quick: hit.slice(0, 13).map((c) => ({ label: c.name, data: `sum|${c.id}` })) }];
    return [(await seriesSummary(t, owner, hit[0], appUrl)).msg];
  }
  // 全部系列：上面合計，下面每個系列一行
  const list: { c: Cat; x: Awaited<ReturnType<typeof seriesSummary>>["x"] }[] = [];
  for (const c of mine.slice(0, 30)) list.push({ c, x: (await seriesSummary(t, owner, c, appUrl)).x });
  const S = (f: (x: (typeof list)[number]["x"]) => number) => list.reduce((a, l) => a + f(l.x), 0);
  const due = S((x) => x.due);
  const owed = S((x) => x.owed);
  const body: Record<string, unknown>[] = [
    pair(`賣出 ${S((x) => x.soldQty)} 隻`, `賣 NT$ ${nt(Math.round(S((x) => x.soldRev)))}`),
    pair("賺", `NT$ ${nt(S((x) => x.earned))}`, { weight: "bold" }, { weight: "bold", color: S((x) => x.earned) >= 0 ? GOOD : BAD, size: "md" }),
    pair("在路上：一定到", `${S((x) => x.sure)} 隻`),
    pair("在路上：未確認", `${S((x) => x.unsure)} 隻`, {}, { color: S((x) => x.unsure) ? WARN : INK }),
    pair("手上現有／還能賣", `${S((x) => x.onHand)}／${S((x) => x.left)} 隻`),
    pair("還要轉給代購", `NT$ ${nt(due)}`, { weight: "bold" }, { weight: "bold", color: due ? ROSE : GOOD }),
    ...(owed ? [pair("代購要退你", `NT$ ${nt(owed)}`, {}, { color: WARN, weight: "bold" })] : []),
    sep("lg"),
    { type: "box", layout: "horizontal", spacing: "sm", ...headPad, contents: [tx_("系列", { flex: 6, size: "xxs", color: MUTE }), ...([["賣出", 2], ["賺", 3], ["在路上", 3], ["還要轉", 3]] as const).map(([h, f]) => tx_(h, { flex: f, size: "xxs", color: MUTE, align: "end", wrap: false }))] },
  ];
  for (const [ri, { c, x }] of list.filter((l) => l.x.soldQty || l.x.sure || l.x.unsure || l.x.left || l.x.due || l.x.owed).slice(0, 20).entries()) {
    // 系列名稱一行就好（太長的後面變「…」）；點這一行看這個系列的總結
    body.push({
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      ...zebra(ri),
      action: { type: "postback", label: cut(c.name, 20), data: `sum|${c.id}`, displayText: `${c.name} 總結` },
      contents: [
        tx_(c.name, { flex: 6, size: "xs", wrap: false, color: ROSE }),
        tx_(String(x.soldQty), { flex: 2, size: "xs", align: "end", wrap: false }),
        tx_(nt(x.earned), { flex: 3, size: "xs", align: "end", wrap: false, color: x.earned >= 0 ? GOOD : BAD }),
        tx_(String(x.sure + x.unsure), { flex: 3, size: "xs", align: "end", wrap: false }),
        tx_(x.due ? nt(x.due) : x.owed ? `退${nt(x.owed)}` : "清", { flex: 3, size: "xs", align: "end", wrap: false, color: x.due ? ROSE : x.owed ? WARN : GOOD }),
      ],
    });
  }
  const text = `總結：賣出 ${S((x) => x.soldQty)} 隻、賺 ${nt(S((x) => x.earned))}；在路上 一定到 ${S((x) => x.sure)}・未確認 ${S((x) => x.unsure)}；還要轉 ${nt(due)}${owed ? `；代購要退 ${nt(owed)}` : ""}`;
  body.push(tx_("點系列名稱看那個系列的總結", { size: "xxs", color: MUTE, margin: "lg" }));
  return [{ text, flex: bubble("總結", `全部系列（${list.length} 個）`, body, undefined, "giga") }];
}

// ── 整個系列：「寶寶一番賞已全部到貨 付款完成」 ──
const PAIDALL = /(付款完成|已付清|付清|已結清|結清|錢付完|都付了|已付款|付完)/;

async function trySeriesDone(t: Tx, ev: BotEvent, owner: string, text: string, appUrl: string): Promise<BotMessage[] | null> {
  const line = text.trim();
  if (/\n/.test(line)) return null;
  const arrived = /(全部|都|全)\s*(到貨|到齊|到了|收到)|到齊|全部到/.test(line) || /已到貨/.test(line);
  const paid = PAIDALL.test(line);
  if (!arrived && !paid) return null;
  const k = line.search(/(已經|已|全部|都|全)?\s*(到貨|到齊|到了|收到|付款完成|已付清|付清|已結清|結清|錢付完|都付了|已付款|付完)/);
  const q = line.slice(0, k).replace(/(已經|已|都|全部|全|的)+\s*$/, "").trim();
  if (!q) return null;
  const mine = await myCats(t, owner);
  // 前面是「代購 系列」的交給對帳；只認整句前面就是系列名稱（或系列名稱的一部分）的
  const kq = normalizeKey(q);
  const hit = matchCats(mine, q).filter((c) => normalizeKey(c.name).includes(kq));
  if (hit.length !== 1) return null;
  const c = hit[0];
  const r = await seriesDone(t, BOT, { owner, categoryId: c.id, arrived, paid, idemKey: ev.eventId });
  const key = randomBytes(6).toString("hex");
  await putJson(t, `linebot:undo:${key}`, { kind: "series", batchIds: [], orderIds: [], series: { payIds: r.payIds, received: r.received, confirmed: r.confirmed }, lineUserId: ev.lineUserId, owner });
  const m = r.money;
  const b: Record<string, unknown>[] = [];
  if (arrived) b.push(pair("到貨（收進庫存）", `${r.receivedQty} 隻`, { weight: "bold" }, { weight: "bold" }), ...(r.receivedQty ? [] : [tx_("（本來就都收到了）", { size: "xs", color: MUTE })]));
  if (paid) {
    if (arrived) b.push(sep());
    b.push(tx_("這次付款", { size: "xs", color: MUTE, weight: "bold" }));
    for (const x of r.paidTo) b.push(pair(x.agent, `NT$ ${nt(x.amount)}`));
    if (!r.paidTo.length) b.push(tx_("（本來就付清了）", { size: "xs", color: MUTE }));
  }
  b.push(sep("lg"));
  b.push(pair("應付", `NT$ ${nt(m.total)}`, { weight: "bold" }, { weight: "bold" }));
  b.push(pair("已轉帳", `NT$ ${nt(m.paid)}`));
  if (m.owed > 0) b.push(pair("代購要退你", `NT$ ${nt(m.owed)}`, { weight: "bold" }, { weight: "bold", color: WARN }));
  else if (m.due > 0) b.push(pair("還要轉", `NT$ ${nt(m.due)}`, { weight: "bold" }, { weight: "bold", color: ROSE }));
  else b.push(pair("付清", "", { weight: "bold", color: GOOD }));
  const head = arrived && paid ? "到貨、付清" : arrived ? "全部到貨" : "付款完成";
  const text2 = `${c.name}：${arrived ? `到貨 ${r.receivedQty} 隻` : ""}${arrived && paid ? "、" : ""}${paid ? `付款 ${nt(r.paidTo.reduce((a, x) => a + x.amount, 0))}` : ""}；應付 ${nt(m.total)}、已轉帳 ${nt(m.paid)}${m.due > 0 ? `、還要轉 ${nt(m.due)}` : m.owed > 0 ? `、代購要退 ${nt(m.owed)}` : "、付清"}`;
  const sb = await seriesBlock(t, owner, c);
  return [
    { text: text2, flex: bubble(head, c.name, b, [linkBtn("復原", { type: "postback", data: `undo|${key}`, displayText: "復原" }), linkBtn("打開 APP 看", { type: "uri", uri: `${appUrl}/ledger?cat=${c.id}` })]) },
    { text: sb.text, flex: sb.card },
  ];
}

// ── 看不懂的時候：從打的字猜想做什麼，用你自己的系列、代購、角色名稱給例子 ──
async function smartHelp(t: Tx, owner: string, text: string): Promise<BotMessage> {
  const r = await getLedgerRules(t);
  const mine = await myCats(t, owner);
  const words = text.split(/[\s，,、+＋\n。；;]+/).filter(Boolean);
  // 打的字裡有沒有系列、代購、角色
  let cat: Cat | null = null;
  for (const w of [text.split(/\n/)[0], ...words]) {
    const h = matchCats(mine, w).filter((c) => normalizeKey(c.name).includes(normalizeKey(w)) || normalizeKey(w).includes(normalizeKey(c.name)));
    if (h.length === 1) {
      cat = h[0];
      break;
    }
  }
  const bs = await t.purchaseBatch.findMany({ where: { orderedById: owner, status: { not: "CANCELLED" }, ...(cat ? { categoryId: cat.id } : {}) }, orderBy: { createdAt: "desc" }, take: 50, select: { categoryId: true, supplier: true, supplierRef: { select: { name: true } }, items: { take: 3, select: { product: { select: { name: true } } } } } });
  const agents = [...new Set(bs.map((b) => b.supplierRef?.name ?? b.supplier ?? "").filter(Boolean))];
  const agent = agents.find((a) => words.some((w) => normalizeKey(w) === normalizeKey(a))) ?? agents[0] ?? "QQ";
  if (!cat && bs[0]?.categoryId) cat = mine.find((c) => c.id === bs[0].categoryId) ?? null;
  const series = cat?.name ?? "診所";
  const short = series.length > 6 ? series.split(/\s+/).pop()!.slice(0, 4) : series;
  // 範例只用簡單的角色名稱，看得懂格式就好
  const T = {
    buy: { name: "記新的採購", ex: [`${series}　　← 第一行：系列`, `${agent}　　← 第二行：代購`, "醫生師傅*1+醫生兔兔*2　← 角色*幾隻，用 + 連起來", "總共3453　← 或「已轉3453」"] },
    pay: { name: "付錢給代購", ex: [`${agent} ${series} 已轉3453`, `${agent} ${series} 已付清3165 尾款65賣貨便`] },
    cut: { name: "沒買到", ex: [`${agent} 醫生兔兔${r.cut[0]}`] },
    sell: { name: "賣出", ex: [`賣 ${short}醫生兔兔 *1 $900 koca`] },
    arrive: { name: "到貨", ex: [`${series} 已全部到貨`] },
    refund: { name: "代購退錢", ex: [`${agent} ${r.refund[0]}500`] },
    stock: { name: "查庫存", ex: [`${short} 庫存`] },
    profit: { name: "查賺多少", ex: [`${short} 賺多少`] },
    sum: { name: "總結", ex: [`${short} 總結`] },
  } as const;
  type K = keyof typeof T;
  const hit: K[] = [];
  const has = (re: RegExp) => re.test(text);
  if (has(/付|轉|匯|清|尾款|款/)) hit.push("pay");
  if (has(new RegExp(`砍|${alt(r.cut)}`))) hit.push("cut");
  if (has(/賣(?!貨便)|koca|上架|下架|售/i)) hit.push("sell");
  if (has(/到貨|到齊|收到|到了/)) hit.push("arrive");
  if (has(/退/)) hit.push("refund");
  if (has(/庫存|剩/)) hit.push("stock");
  if (has(/賺|成本|利潤/)) hit.push("profit");
  if (has(/總結|總覽|結算/)) hit.push("sum");
  // 有很多行、有 + 或 * 的，多半是在記採購
  if (/\n/.test(text.trim()) || /[+＋*]/.test(text)) hit.unshift("buy");
  const show: K[] = hit.length ? [...new Set(hit)].slice(0, 2) : ["buy"];
  const lines = ["看不懂，沒有記。", "照這個格式打："];
  for (const k of show) lines.push("", `【${T[k].name}】`, ...T[k].ex);
  lines.push("", "其他寫法傳「說明」");
  return { text: lines.join("\n"), quick: [{ label: `${cut(short, 8)} 庫存`, text: `${short} 庫存` }, { label: `${cut(short, 8)} 總結`, text: `${short} 總結` }, { label: "全部寫法", text: "說明" }] };
}

// ── 已付款、還沒到貨：每個代購一行（錢付清了、東西還沒收到幾隻） ──
async function paidNotArrived(t: Tx, owner: string, q: string, appUrl: string): Promise<BotMessage> {
  const mine = await myCats(t, owner);
  let cats = mine;
  if (q) {
    const hit = matchCats(mine, q);
    if (!hit.length) return { text: `找不到「${q}」這個系列。` };
    cats = hit;
  }
  const bs = await t.purchaseBatch.findMany({
    where: { orderedById: owner, status: { not: "CANCELLED" }, categoryId: { in: cats.map((c) => c.id) } },
    orderBy: { createdAt: "asc" },
    select: { id: true, categoryId: true, supplier: true, supplierRef: { select: { name: true } }, items: { select: { qty: true, cancelledQty: true, receivingLines: { select: { receivedQty: true } } } } },
  });
  const { batchPaySummary } = await import("./batch-ops");
  const pay = await batchPaySummary(t, bs.map((b) => b.id));
  type Row = { catId: string; cat: string; agent: string; waiting: number; paid: number; due: number };
  // 同一個系列、同一個代購的好幾團合成一行
  const byKey = new Map<string, Row>();
  for (const b of bs) {
    const waiting = b.items.reduce((a, i) => a + Math.max(0, i.qty - i.cancelledQty - i.receivingLines.reduce((s, l) => s + l.receivedQty, 0)), 0);
    const p = pay.get(b.id);
    if (!waiting || !p || p.paidTwd <= 0) continue;
    // 付清的、跟只付一部分的都列（只付一部分的寫還要轉多少）
    const agent = b.supplierRef?.name ?? b.supplier ?? "代購";
    const key = `${b.categoryId}|${agent}`;
    const x = byKey.get(key) ?? { catId: b.categoryId ?? "", cat: cats.find((c) => c.id === b.categoryId)?.name ?? "", agent, waiting: 0, paid: 0, due: 0 };
    x.waiting += waiting;
    x.paid += p.paidTwd;
    x.due += Math.max(0, p.dueTwd);
    byKey.set(key, x);
  }
  const rows: Row[] = [...byKey.values()];
  if (!rows.length) return { text: q ? `「${cats[0].name}」沒有已付款、還沒到貨的。` : "沒有已付款、還沒到貨的。" };
  // 同一個系列排在一起（系列照最近買的順序）
  const order = new Map(cats.map((c, i) => [c.name, i]));
  rows.sort((x, y) => (order.get(x.cat) ?? 0) - (order.get(y.cat) ?? 0));
  const body: Record<string, unknown>[] = [
    { type: "box", layout: "horizontal", spacing: "sm", ...headPad, contents: [tx_("系列／代購", { flex: 6, size: "xxs", color: MUTE }), ...([["沒到", 2], ["已付", 3], ["還要轉", 3]] as const).map(([h, f]) => tx_(h, { flex: f, size: "xxs", color: MUTE, align: "end", wrap: false }))] },
    sep("sm"),
  ];
  rows.slice(0, 25).forEach((r, i) =>
    body.push({
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      ...zebra(i),
      // 點這一行：看是哪些角色還沒到
      action: { type: "postback", label: cut(r.agent, 20), data: `pna|${r.catId}|${r.agent}`.slice(0, 300), displayText: `${r.agent}（${r.cat}）哪些還沒到` },
      contents: [
        { type: "box", layout: "vertical", flex: 6, contents: [tx_(r.agent, { size: "xs", wrap: false, weight: "bold", color: ROSE }), tx_(r.cat, { size: "xxs", color: MUTE, wrap: false })] },
        tx_(`${r.waiting} 隻`, { flex: 2, size: "xs", align: "end", wrap: false, weight: "bold" }),
        tx_(nt(r.paid), { flex: 3, size: "xs", align: "end", wrap: false }),
        tx_(r.due ? nt(r.due) : "付清", { flex: 3, size: "xs", align: "end", wrap: false, color: r.due ? ROSE : GOOD }),
      ],
    }),
  );
  const tw = rows.reduce((a, r) => a + r.waiting, 0);
  const tp = rows.reduce((a, r) => a + r.paid, 0);
  body.push(sep("lg"));
  body.push(pair(`合計 ${rows.length} 筆、沒到 ${tw} 隻`, `已付 NT$ ${nt(tp)}`, { weight: "bold" }, { weight: "bold" }));
  body.push(tx_("點代購名稱看是哪些角色還沒到", { size: "xxs", color: MUTE, margin: "md" }));
  const text = `已付款、還沒到貨：\n${rows.map((r) => `${r.cat}｜${r.agent}：沒到 ${r.waiting} 隻、已付 ${nt(r.paid)}${r.due ? `、還要轉 ${nt(r.due)}` : "、付清"}`).join("\n")}`;
  return { text, flex: bubble("已付款、還沒到貨", q ? cats.map((c) => c.name).join("、") : "全部系列", body, [linkBtn("打開 APP 看", { type: "uri", uri: `${appUrl}/inventory` })], "giga") };
}

// ── 常用的問法 ──
// 還欠多少／欠誰錢／還沒付；要退多少；待出貨／客訂／誰還沒寄；未確認；在路上／還沒到；剩多少（＝庫存）；賺多少（＝總結）
const Q = {
  due: /(還欠|欠誰|欠多少|還要付|要付多少|還要轉|要轉多少|還沒付|未付款|沒付款|尾款)/,
  owed: /(要退多少|誰要退|退我多少|多轉|多付)/,
  ship: /(待出貨|還沒出貨|未出貨|誰還沒寄|還沒寄|客訂|客定|要寄)/,
  unsure: /(未確認|還沒確認|不一定|沒確定|待確認)/,
  road: /(在路上|還沒到|未到貨|沒到貨|還在路上)/,
  stock: /(剩多少|剩幾隻|還剩|有什麼貨|現貨|還有幾隻|有幾隻)/,
  profit: /^(賺多少|賺了多少|總共賺|賺多少錢)[?？]*$/,
};
const tail = /(有哪些|有什麼|有誰|多少|嗎|呢|[?？])*$/;

function seriesPart(text: string, re: RegExp) {
  return text.replace(re, " ").replace(tail, "").replace(/(的|還有|目前|現在|全部|錢|款項|款|了)/g, " ").replace(tail, "").trim();
}

type QRow = { main: string; sub?: string; data?: string; cols: { text: string; color?: string; bold?: boolean }[] };
function listCard(eyebrow: string, title: string, heads: [string, number][], rows: QRow[], foot: Record<string, unknown>[], appUrl: string, path = "/ledger") {
  const body: Record<string, unknown>[] = [
    { type: "box", layout: "horizontal", spacing: "sm", ...headPad, contents: heads.map(([h, f], i) => tx_(h, { flex: f, size: "xxs", color: MUTE, align: i ? "end" : "start", wrap: false })) },
    sep("sm"),
  ];
  rows.slice(0, 25).forEach((r, i) =>
    body.push({
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      ...zebra(i),
      ...(r.data ? { action: { type: "postback", label: cut(r.main, 20), data: r.data.slice(0, 300), displayText: `${r.main}${r.sub ? `（${r.sub}）` : ""} 哪些還沒到` } } : {}),
      contents: [
        { type: "box", layout: "vertical", flex: heads[0][1], contents: [tx_(r.main, { size: "xs", wrap: false, weight: "bold", ...(r.data ? { color: ROSE } : {}) }), ...(r.sub ? [tx_(r.sub, { size: "xxs", color: MUTE, wrap: false })] : [])] },
        ...r.cols.map((c, j) => tx_(c.text, { flex: heads[j + 1][1], size: "xs", align: "end", wrap: false, color: c.color ?? INK, weight: c.bold ? "bold" : "regular" })),
      ],
    }),
  );
  if (rows.length > 25) body.push(tx_(`……還有 ${rows.length - 25} 筆，打開 APP 看`, { size: "xs", color: MUTE }));
  if (foot.length) body.push(sep("lg"), ...foot);
  return bubble(eyebrow, title, body, [linkBtn("打開 APP 看", { type: "uri", uri: `${appUrl}${path}` })], "giga");
}

/** 每個代購（分系列）：應付、已轉、還要轉、代購要退、還沒到幾隻、未確認幾隻 */
/** 團的備註裡「留 20 走賣貨便」加起來 */
const keepOf = (notes: string | null) => [...(notes ?? "").matchAll(/留 (\d+) 走賣貨便/g)].reduce((a, m) => a + Number(m[1]), 0);
/** 還要轉給代購的（走賣貨便的那些不算） */
const owe = (r: { total: number; paid: number; keep: number }) => r.total - r.paid - r.keep;

async function agentRows(t: Tx, owner: string, cats: Cat[]) {
  const bs = await t.purchaseBatch.findMany({
    where: { orderedById: owner, status: { not: "CANCELLED" }, categoryId: { in: cats.map((c) => c.id) } },
    orderBy: { createdAt: "asc" },
    select: { id: true, categoryId: true, notes: true, supplier: true, supplierRef: { select: { name: true } }, items: { select: { qty: true, cancelledQty: true, confirmedQty: true, receivingLines: { select: { receivedQty: true } } } } },
  });
  const { batchPaySummary } = await import("./batch-ops");
  const pay = await batchPaySummary(t, bs.map((b) => b.id));
  const map = new Map<string, { catId: string; cat: string; agent: string; total: number; paid: number; keep: number; waiting: number; unsure: number; order: number }>();
  const order = new Map(cats.map((c, i) => [c.id, i]));
  for (const b of bs) {
    const agent = b.supplierRef?.name ?? b.supplier ?? "代購";
    const key = `${b.categoryId}|${agent}`;
    const x = map.get(key) ?? { catId: b.categoryId ?? "", cat: cats.find((c) => c.id === b.categoryId)?.name ?? "", agent, total: 0, paid: 0, keep: 0, waiting: 0, unsure: 0, order: order.get(b.categoryId ?? "") ?? 0 };
    const p = pay.get(b.id);
    x.total += p?.totalTwd ?? 0;
    x.paid += p?.paidTwd ?? 0;
    // 「留 20 走賣貨便」：剩下的這些走賣貨便結帳，不算欠代購
    x.keep += Math.min(keepOf(b.notes), Math.max(0, (p?.totalTwd ?? 0) - (p?.paidTwd ?? 0)));
    for (const i of b.items) {
      const active = i.qty - i.cancelledQty;
      x.waiting += Math.max(0, active - i.receivingLines.reduce((a, l) => a + l.receivedQty, 0));
      x.unsure += Math.max(0, active - i.confirmedQty);
    }
    map.set(key, x);
  }
  return [...map.values()].sort((a, b) => a.order - b.order);
}

/** 還要轉：一個代購一塊（代購名稱＋合計），底下列有哪些系列要付；點代購或系列可以付款、改運費 */
function dueCard(rows: Awaited<ReturnType<typeof agentRows>>, title: string, appUrl: string, keep: Awaited<ReturnType<typeof agentRows>> = []): BotMessage {
  const groups = new Map<string, typeof rows>();
  for (const r of rows) groups.set(r.agent, [...(groups.get(r.agent) ?? []), r]);
  const list = [...groups.entries()].map(([agent, rs0]) => ({ agent, rs: [...rs0].sort((a, b) => owe(b) - owe(a)), due: rs0.reduce((a, r) => a + owe(r), 0) })).sort((a, b) => b.due - a.due);
  const total = list.reduce((a, g) => a + g.due, 0);
  const body: Record<string, unknown>[] = [];
  list.slice(0, 15).forEach((g, i) => {
    body.push({
      type: "box",
      layout: "vertical",
      ...zebra(i),
      spacing: "xs",
      contents: [
        { type: "box", layout: "horizontal", action: { type: "postback", label: cut(g.agent, 20), data: `owe|a|all|${g.agent}`.slice(0, 300), displayText: `${g.agent} 還要轉` }, contents: [tx_(g.agent, { flex: 5, weight: "bold", color: ROSE, wrap: false }), tx_(nt(g.due), { flex: 3, align: "end", weight: "bold", color: ROSE, wrap: false })] },
        ...g.rs.map((r) => ({ type: "box", layout: "horizontal", paddingStart: "10px", action: { type: "postback", label: cut(r.cat, 20), data: `owe|s|${r.catId}|${g.agent}`.slice(0, 300), displayText: `${g.agent}｜${r.cat}` }, contents: [tx_(r.cat || "（沒有系列）", { flex: 5, size: "xs", color: MUTE, wrap: false }), tx_(nt(owe(r)), { flex: 3, size: "xs", align: "end", color: INK, wrap: false })] })),
      ],
    });
  });
  if (list.length > 15) body.push(tx_(`……還有 ${list.length - 15} 個代購，打開 APP 看`, { size: "xs", color: MUTE }));
  body.push(sep("lg"), pair(`合計 ${list.length} 個代購`, `NT$ ${nt(total)}`, { weight: "bold" }, { weight: "bold", color: ROSE }), tx_("點代購或系列：付清、付其他金額、改日本運費", { size: "xxs", color: MUTE, margin: "sm" }));
  // 走賣貨便結帳的：不算欠，另外列
  const keepSum = keep.reduce((a, r) => a + r.keep, 0);
  if (keepSum > 0) body.push(sep("lg"), pair("走賣貨便結帳（不算欠）", `NT$ ${nt(keepSum)}`, { size: "sm", color: MUTE }, { size: "sm", color: MUTE }), ...keep.slice(0, 10).map((r) => pair(`${r.agent}｜${r.cat}`, nt(r.keep), { size: "xs", color: MUTE }, { size: "xs", color: MUTE })));
  const text = `還要轉（${title}）：\n${list.map((g) => `${g.agent} ${nt(g.due)}\n${g.rs.map((r) => `　${r.cat} ${nt(owe(r))}`).join("\n")}`).join("\n")}\n合計 ${nt(total)}${keepSum > 0 ? `\n走賣貨便結帳（不算欠）${nt(keepSum)}` : ""}`;
  return { text, flex: bubble("還要轉", title, body, [linkBtn("打開 APP 看", { type: "uri", uri: `${appUrl}/payables` })]) };
}

async function tryQuestion(t: Tx, owner: string, text: string, appUrl: string): Promise<BotMessage[] | null> {
  if (/\n/.test(text.trim()) || text.length > 30) return null;
  // 有金額的是在記帳，不是在問
  if (/\d{2,}/.test(text)) return null;
  const kind = (Object.keys(Q) as (keyof typeof Q)[]).find((k) => Q[k].test(text));
  if (!kind) return null;
  if (kind === "stock") return stock(t, owner, seriesPart(text, Q.stock), 0);
  if (kind === "profit") return summary0(t, owner, "", appUrl);
  const mine = await myCats(t, owner);
  if (!mine.length) return [{ text: "你還沒有記過採購。" }];
  const q = seriesPart(text, Q[kind]);
  let cats = mine;
  let agentQ: string | null = null; // 「星願 還欠多少」：只看這個代購
  if (q) {
    const hit = matchCats(mine, q);
    if (hit.length) cats = hit;
    else {
      const name = await agentExact(t, q);
      const all = await agentRows(t, owner, mine);
      const k = normalizeKey(q);
      const match = name ? [name] : [...new Set(all.map((r) => r.agent).filter((a) => normalizeKey(a).includes(k)))];
      if (match.length !== 1) return null; // 前面不是系列、也不是代購：交給別的
      agentQ = match[0];
    }
  }
  const title = agentQ ?? (q ? cats.map((c) => c.name).join("、") : "全部系列");
  const rowsOf = async () => (await agentRows(t, owner, cats)).filter((r) => !agentQ || r.agent === agentQ);
  if (kind === "due") {
    const all = await rowsOf();
    const rows = all.filter((r) => owe(r) > 0);
    const keep = all.filter((r) => r.keep > 0);
    if (!rows.length) return [{ text: `代購的錢都付清了。${keep.length ? `\n走賣貨便結帳：\n${keep.map((r) => `${r.agent}｜${r.cat} ${nt(r.keep)}`).join("\n")}` : ""}` }];
    return [dueCard(rows, title, appUrl, keep)];
  }
  if (kind === "owed") {
    const rows = (await rowsOf()).filter((r) => r.paid - r.total > 0);
    if (!rows.length) return [{ text: "沒有代購要退錢。" }];
    const sumv = rows.reduce((a, r) => a + Math.abs(r.total - r.paid), 0);
    const label = "代購要退";
    const text2 = `${label}：\n${rows.map((r) => `${r.cat}｜${r.agent}：${label} ${nt(Math.abs(r.total - r.paid))}`).join("\n")}\n合計 ${nt(sumv)}`;
    return [
      {
        text: text2,
        flex: listCard(label, title, [["系列／代購", 6], ["應付", 3], ["已轉", 3], [label, 3]], rows.map((r) => ({ main: r.agent, sub: r.cat, cols: [{ text: nt(r.total) }, { text: nt(r.paid) }, { text: nt(Math.abs(r.total - r.paid)), color: WARN, bold: true }] })), [pair(`合計 ${rows.length} 筆`, `NT$ ${nt(sumv)}`, { weight: "bold" }, { weight: "bold", color: WARN })], appUrl, "/payables"),
      },
    ];
  }
  if (kind === "road" || kind === "unsure") {
    const rows = (await rowsOf()).filter((r) => (kind === "road" ? r.waiting > 0 : r.unsure > 0));
    if (!rows.length) return [{ text: kind === "road" ? "沒有還在路上的。" : "沒有未確認的（都對過單了）。" }];
    const n = rows.reduce((a, r) => a + (kind === "road" ? r.waiting : r.unsure), 0);
    const label = kind === "road" ? "在路上" : "未確認";
    const text2 = `${label}：\n${rows.map((r) => `${r.cat}｜${r.agent}：${kind === "road" ? `沒到 ${r.waiting} 隻` : `未確認 ${r.unsure} 隻`}${owe(r) > 0 ? `、還要轉 ${nt(owe(r))}` : "、付清"}`).join("\n")}`;
    return [
      {
        text: text2,
        flex: listCard(
          label,
          title,
          [["系列／代購", 6], [kind === "road" ? "沒到" : "未確認", 3], ["付款", 3]],
          rows.map((r) => ({ main: r.agent, sub: r.cat, data: `pna|${r.catId}|${r.agent}`, cols: [{ text: `${kind === "road" ? r.waiting : r.unsure} 隻`, bold: true, color: kind === "unsure" ? WARN : INK }, owe(r) > 0 ? { text: `差 ${nt(owe(r))}`, color: ROSE } : { text: "付清", color: GOOD }] })),
          [pair(`合計 ${rows.length} 筆`, `${n} 隻`, { weight: "bold" }, { weight: "bold" }), ...(kind === "unsure" ? [tx_("對完代購可以傳：YUANS 其餘已匯款（沒砍的都算買到）", { size: "xxs", color: MUTE })] : [])],
          appUrl,
          kind === "road" ? "/inventory" : "/reconcile",
        ),
      },
    ];
  }
  // 待出貨：客人訂了、還沒給的
  const rows: QRow[] = [];
  let n = 0;
  for (const c of cats) {
    const v = await ledgerView(t, { categoryId: c.id, owner });
    for (const x of v.chars.filter((x) => x.demand > 0)) {
      n += x.demand;
      rows.push({ main: shortName(x.name, c.name), sub: c.name, cols: [{ text: `${x.demand} 隻`, bold: true, color: ROSE }, { text: `現有 ${x.onHand}`, color: x.onHand >= x.demand ? GOOD : MUTE }] });
    }
  }
  if (!rows.length) return [{ text: "沒有待出貨的。" }];
  const text2 = `待出貨（客訂還沒給）：\n${rows.map((r) => `${r.sub}｜${r.main}：${r.cols[0].text}（${r.cols[1].text}）`).join("\n")}`;
  return [{ text: text2, flex: listCard("待出貨（客訂還沒給）", title, [["系列／角色", 6], ["客訂", 3], ["手上", 3]], rows, [pair(`合計 ${rows.length} 種`, `${n} 隻`, { weight: "bold" }, { weight: "bold" }), tx_("手上是綠色的＝貨到了，可以寄", { size: "xxs", color: MUTE })], appUrl, "/shipping") }];
}

// ── 聊天室下方固定選單（六個按鈕）：在 APP 設定按一下就建立，換掉舊的 ──
const MENU_NAME = "代購帳房 常用";
const MENU_CELLS = ["庫存", "總結", "還欠多少", "已付款未到貨", "待出貨", "說明"];

export async function setupRichMenu(token: string, imageUrl: string) {
  const api = async (url: string, init: RequestInit) => {
    const r = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) }, cache: "no-store" });
    if (!r.ok) throw new BizError(`LINE 回應錯誤（${r.status}）：${(await r.text()).slice(0, 200)}`);
    return r;
  };
  const W = 2500;
  const H = 1686;
  const areas = MENU_CELLS.map((text, i) => ({
    bounds: { x: Math.round(((i % 3) * W) / 3), y: i < 3 ? 0 : H / 2, width: Math.round(W / 3), height: H / 2 },
    action: { type: "message", label: text, text },
  }));
  const img = await fetch(imageUrl, { cache: "no-store" });
  if (!img.ok) throw new BizError("找不到選單圖片");
  const bytes = Buffer.from(await img.arrayBuffer());
  // 舊的（同名的）先刪掉
  const list = (await (await api("https://api.line.me/v2/bot/richmenu/list", { method: "GET" })).json()) as { richmenus?: { richMenuId: string; name: string }[] };
  const created = (await (
    await api("https://api.line.me/v2/bot/richmenu", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ size: { width: W, height: H }, selected: true, name: MENU_NAME, chatBarText: "常用", areas }) })
  ).json()) as { richMenuId: string };
  await api(`https://api-data.line.me/v2/bot/richmenu/${created.richMenuId}/content`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: bytes });
  await api(`https://api.line.me/v2/bot/user/all/richmenu/${created.richMenuId}`, { method: "POST" });
  for (const m of list.richmenus ?? []) if (m.name === MENU_NAME && m.richMenuId !== created.richMenuId) await api(`https://api.line.me/v2/bot/richmenu/${m.richMenuId}`, { method: "DELETE" }).catch(() => null);
  return { id: created.richMenuId };
}

/** 某個代購、某個系列：哪些角色還沒到（每團加起來） */
async function notArrivedItems(t: Tx, owner: string, c: Cat, agent: string, appUrl: string): Promise<BotMessage> {
  const ak = normalizeKey(agent);
  const bs = (
    await t.purchaseBatch.findMany({
      where: { orderedById: owner, status: { not: "CANCELLED" }, categoryId: c.id },
      orderBy: { createdAt: "asc" },
      select: { supplier: true, supplierRef: { select: { name: true } }, items: { select: { qty: true, cancelledQty: true, confirmedQty: true, product: { select: { id: true, name: true } }, receivingLines: { select: { receivedQty: true } } } } },
    })
  ).filter((b) => normalizeKey(b.supplierRef?.name ?? b.supplier ?? "") === ak);
  const per = new Map<string, { name: string; waiting: number; unsure: number }>();
  for (const b of bs)
    for (const i of b.items) {
      const active = i.qty - i.cancelledQty;
      const w = Math.max(0, active - i.receivingLines.reduce((s2, l) => s2 + l.receivedQty, 0));
      if (!w) continue;
      const x = per.get(i.product.id) ?? { name: i.product.name, waiting: 0, unsure: 0 };
      x.waiting += w;
      x.unsure += Math.min(w, Math.max(0, active - i.confirmedQty));
      per.set(i.product.id, x);
    }
  const rows = [...per.values()];
  if (!rows.length) return { text: `「${agent}」在「${c.name}」的都到了。` };
  const n = rows.reduce((s2, r) => s2 + r.waiting, 0);
  const text = `${agent}（${c.name}）還沒到：\n${rows.map((r) => `${r.name} ×${r.waiting}${r.unsure ? `（未確認 ${r.unsure}）` : ""}`).join("\n")}\n共 ${n} 隻`;
  return {
    text,
    flex: listCard(
      "還沒到貨",
      `${agent}・${c.name}`,
      [["角色", 7], ["沒到", 3]],
      rows.map((r) => ({ main: shortName(r.name, c.name), sub: r.unsure ? `未確認 ${r.unsure} 隻` : undefined, cols: [{ text: `${r.waiting} 隻`, bold: true }] })),
      [pair(`共 ${rows.length} 種`, `${n} 隻`, { weight: "bold" }, { weight: "bold" }), tx_("收到了在 APP「收貨」登記，這裡就會少掉", { size: "xxs", color: MUTE })],
      appUrl,
      "/inventory",
    ),
    quick: [{ label: "已付款未到貨", text: "已付款未到貨" }, { label: `${cut(c.name, 8)} 庫存`, text: `${c.name} 庫存` }],
  };
}

// ── 說明：先選要做什麼，再給「可以直接複製改」的範本（範本單獨一則，長按就能複製） ──
type HelpKey = "buy" | "pay" | "cut" | "refund" | "arrive" | "sell" | "ask" | "mark";
const HELP: Record<HelpKey, { title: string; desc: string }> = {
  buy: { title: "記新的採購", desc: "跟代購買了東西" },
  pay: { title: "付錢給代購", desc: "轉帳、尾款走賣貨便" },
  cut: { title: "沒買到・對完代購", desc: "砍單、其餘已匯款" },
  refund: { title: "代購退錢", desc: "多付的錢退回來" },
  arrive: { title: "到貨・付清", desc: "整個系列全部收到、付清" },
  sell: { title: "賣出・上架", desc: "KOCA、賣貨便" },
  mark: { title: "符號", desc: "❌ ⭕ ✅ 代表什麼" },
  ask: { title: "查詢", desc: "庫存、總結、還欠…" },
};

function helpMenu(name: string): BotMessage {
  const body: Record<string, unknown>[] = (Object.keys(HELP) as HelpKey[]).map((k, i) => ({
    type: "box",
    layout: "horizontal",
    spacing: "md",
    ...zebra(i),
    action: { type: "postback", label: HELP[k].title, data: `help|${k}`, displayText: `說明：${HELP[k].title}` },
    contents: [tx_(HELP[k].title, { flex: 5, weight: "bold", color: ROSE, wrap: false }), tx_(HELP[k].desc, { flex: 5, size: "xs", color: MUTE, align: "end", wrap: false })],
  }));
  body.push(tx_("點一項，會給你可以直接複製來改的範本", { size: "xxs", color: MUTE, margin: "lg" }));
  return { text: "怎麼用：記新的採購／付錢給代購／沒買到／代購退錢／到貨付清／賣出上架／符號／查詢（點選單看範本）", flex: bubble(name ? `怎麼用（${name}）` : "怎麼用", "要做什麼？", body) };
}

/** 範本裡用你最近的系列、代購名稱 */
async function helpCtx(t: Tx, ev: BotEvent, owner: string) {
  const last = await getJson<{ catId: string; agent: string | null }>(t, `linebot:lastcat:${ev.lineUserId}`);
  const cat = last?.catId ? await t.category.findUnique({ where: { id: last.catId }, select: { name: true } }) : null;
  const b = await t.purchaseBatch.findFirst({ where: { orderedById: owner, status: { not: "CANCELLED" } }, orderBy: { createdAt: "desc" }, select: { supplier: true, supplierRef: { select: { name: true } }, category: { select: { name: true } } } });
  return { series: cat?.name ?? b?.category?.name ?? "系列名稱", agent: last?.agent ?? b?.supplierRef?.name ?? b?.supplier ?? "代購名稱" };
}

function helpTopic(k: HelpKey, c: { series: string; agent: string }, r: LedgerRules): BotMessage[] {
  const S = c.series;
  const A = c.agent;
  const copy = (x: string): BotMessage => ({ text: x });
  const intro = (lines: string[], quick?: QuickItem[]): BotMessage => ({ text: [`【${HELP[k].title}】`, ...lines, "", "下面是範本（一則一個）：長按 → 複製 → 改數字和名字再傳"].join("\n"), quick });
  switch (k) {
    case "buy":
      return [
        intro(["第一行：系列", "第二行：代購（沒建過的會自動新增）", "第三行：角色*幾隻，用 + 連起來（全部 1 隻可以寫「各1」）", "最後一行：總共多少（或「已轉多少」）"]),
        copy(`${S}\n${A}\n角色*1+角色*2\n總共0`),
      ];
    case "pay":
      return [
        intro(["代購寫最前面，後面寫付了多少", "「留20賣貨便」＝還剩 20 元之後走賣貨便", "要指定系列就寫在代購前面", "剛記完一筆的話，可以只打「已轉多少」"]),
        copy(`${A} ${r.paid[0]}0 留20賣貨便`),
        copy(`${S} ${A} ${r.paid[0]}0`),
      ];
    case "cut":
      return [
        intro(["只是某隻沒買到：代購＋角色＋沒買到", "跟代購對完帳：第一行系列，第二行寫砍哪些、其餘已匯款", "對完以後，沒砍的都算買到（一定到）"]),
        copy(`${A} 角色${r.cut[0]}`),
        copy(`${S}\n${A} 角色+角色全砍，其餘已匯款，留20賣貨便`),
      ];
    case "refund":
      return [intro(["代購寫最前面，後面寫退了多少"]), copy(`${A} ${r.refund[0]}0`)];
    case "arrive":
      return [intro(["整個系列一起處理：還沒收到的全部收進庫存、每個代購還要轉的都付清", "可以只寫其中一個（只寫到貨、或只寫付清）"]), copy(`${S} 已全部到貨 付款完成`)];
    case "sell":
      return [
        intro(["「賣」＋系列和角色＋幾隻＋價錢＋平台", "沒寫價錢就用 APP 設的售價", "也可以：koca上架、賣貨便上架、下架", "賣完會給你這系列的庫存，避免超賣"]),
        copy(`賣 ${S}角色 *1 $0 koca`),
        copy(`${S}\n角色*1 賣貨便上架`),
      ];
    case "mark":
      return [{ text: [`【${HELP.mark.title}】`, `${r.koca[0]}＝KOCA 上架`, `${r.myship[0]}＝賣貨便上架`, `${r.sold[0]}＝已賣掉`, "*2＝買兩隻；角色後面寫 3 位數以上＝這家的單價（小甲蟲458）", "", "符號和說法可以在 APP「設定 → 記帳寫法」改"].join("\n") }];
    case "ask":
      return [
        {
          text: [`【${HELP.ask.title}】點下面的按鈕，或照著打（前面可以加系列或代購）`, "", `庫存　　　${S} 庫存`, `總結　　　${S} 總結`, `賺多少　　${S} 賺多少`, `還欠多少　${A} 還欠多少`, "已付未到　已付款未到貨", "待出貨　　待出貨", "未確認　　未確認", "在路上　　在路上", "代購要退　要退多少"].join("\n"),
          quick: [
            { label: `${cut(S, 8)} 庫存`, text: `${S} 庫存` },
            { label: `${cut(S, 8)} 總結`, text: `${S} 總結` },
            { label: "還欠多少", text: "還欠多少" },
            { label: "已付款未到貨", text: "已付款未到貨" },
            { label: "待出貨", text: "待出貨" },
            { label: "未確認", text: "未確認" },
            { label: "在路上", text: "在路上" },
          ],
        },
      ];
  }
}

// ── 規則看不懂：交給 AI 整理成機器人看得懂的寫法，先給人確認，按「對」才照著記 ──
// 只傳打的那句、系列和代購名稱（不傳客人資料）；沒有設定金鑰、或 AI 連不上，就回到「看不懂＋範例」
const AI_MODELS = () => [process.env.GEMINI_MODEL?.trim(), "gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-flash-lite-latest"].filter((x): x is string => !!x);

async function aiOrHelp(t: Tx, ev: BotEvent, owner: string, text: string): Promise<BotMessage> {
  const key = (process.env.GEMINI_API_KEY || "").trim();
  if (!key || ev.fromAi || !text.trim()) {
    if (!ev.fromAi) await logUnknown(t, text, "看不懂");
    return smartHelp(t, owner, text);
  }
  const mine = await myCats(t, owner);
  const agents = [...new Set((await t.purchaseBatch.findMany({ where: { orderedById: owner }, orderBy: { createdAt: "desc" }, take: 200, select: { supplier: true, supplierRef: { select: { name: true } } } })).map((b) => b.supplierRef?.name ?? b.supplier ?? "").filter((n) => n && !junkAgent(n)))].slice(0, 40);
  const last = await getJson<{ catId: string; agent: string | null }>(t, `linebot:lastcat:${ev.lineUserId}`);
  const lastCat = last?.catId ? mine.find((c) => c.id === last.catId)?.name : null;
  // 帳號、電話這種長數字不傳給 AI
  const r = await askAi(key, maskPrivate(text), { series: mine.slice(0, 40).map((c) => c.name), agents, lastSeries: lastCat ?? null, lastAgent: last?.agent ?? null });
  if (!r?.command) {
    await logUnknown(t, text, r ? "AI 也看不懂" : "AI 沒回應（可能額度用完）");
    return smartHelp(t, owner, text);
  }
  await putJson(t, `linebot:ai:${ev.lineUserId}`, { command: r.command, eventId: ev.eventId, text, at: Date.now() });
  const body: Record<string, unknown>[] = [
    tx_(r.meaning || "我把你的意思整理成這樣：", { size: "sm" }),
    { type: "box", layout: "vertical", backgroundColor: "#F6F0E9", cornerRadius: "8px", paddingAll: "10px", margin: "md", contents: r.command.split("\n").map((l) => tx_(l, { size: "sm", weight: "bold" })) },
    tx_("按「對，照這樣記」就會照這樣記，記完一樣可以按「復原」", { size: "xxs", color: MUTE, margin: "md" }),
  ];
  return {
    text: `AI 判斷你是要：\n${r.command}\n（${r.meaning}）`,
    flex: bubble("AI 幫你整理", "是這個意思嗎？", body, [linkBtn("對，照這樣記", { type: "postback", data: "ai|yes", displayText: "對，照這樣記" }), linkBtn("不是", { type: "postback", data: "ai|no", displayText: "不是" })]),
  };
}

export async function askAi(key: string, text: string, ctx: { series: string[]; agents: string[]; lastSeries: string | null; lastAgent: string | null }): Promise<{ command: string | null; meaning: string } | null> {
  const prompt = [
    "你是代購記帳 LINE 機器人的翻譯員。把使用者的話改寫成機器人看得懂的「標準寫法」，只能用下面這些格式，不要自己發明：",
    "1. 記新的採購（多行）：第一行系列、第二行代購、第三行「角色*數量+角色*數量」、最後一行「總共金額」或「已轉金額」",
    "1b. 代購傳來的收款通知／匯款明細（整段貼上）：第一行系列，第二行「代購 商品單價*數量 商品單價*數量」（每個商品寫它自己的單價，例「星願 醫生兔兔570*1 護士栗子570*1」）；受注、受注版不用寫；沒買到、不收費的不要寫；通知裡寫的是請你匯款，不代表已經付了，不要加已轉；有寫不含二補就在最後加「需二補」",
    "2. 付錢給代購：「代購 已轉金額」；要指定系列寫「系列 代購 已轉金額」；還剩一點走賣貨便寫「代購 已轉金額 留20賣貨便」；說「錢都轉了／付清了」但沒講金額，寫「代購 已付清」",
    "3. 沒買到：「代購 角色沒買到」",
    "4. 對完代購（多行）：第一行系列、第二行「代購 角色+角色全砍，其餘已匯款」（可加「，留20賣貨便」）",
    "5. 代購退錢：「代購 已退款金額」；日本境內運費改成多少：「系列 代購 境內運50」",
    "6. 整個系列到貨或付清：「系列 已全部到貨」「系列 付款完成」",
    "7. 賣出：「賣 系列角色 *數量 $價錢 koca」（平台是 koca 或 賣貨便）；上架：「系列\\n角色*數量 koca上架」",
    "8. 查詢：「系列 庫存」「系列 總結」「系列 賺多少」「還欠多少」「已付款未到貨」「待出貨」「未確認」「在路上」",
    "規則：系列、代購名稱盡量用下面清單裡的正確寫法，但使用者寫的代購名稱跟清單裡的都不像（例如 RCHM 跟 YY Select），就照使用者寫的、不要換成別的代購；使用者沒說系列或代購時，用「上一次」的；數字照使用者說的，不要自己算或亂填；不可以留下「金額」「數量」「角色」「系列」「代購」這種沒填的字；缺必要的數字就用不需要數字的寫法（例如「已付清」），真的不行 command 給 null；看不出是要記帳或查詢，command 就給 null。",
    `系列清單：${ctx.series.join("、") || "（沒有）"}`,
    `代購清單：${ctx.agents.join("、") || "（沒有）"}`,
    `上一次的系列：${ctx.lastSeries ?? "（沒有）"}；上一次的代購：${ctx.lastAgent ?? "（沒有）"}`,
    '只回 JSON：{"command": "標準寫法（多行用 \\n）或 null", "meaning": "用台灣繁體中文一句話說明你理解的意思"}',
    `使用者說：${text.slice(0, 1500)}`,
  ].join("\n");
  for (const model of AI_MODELS()) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15_000);
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: "application/json" } }),
        signal: ac.signal,
        cache: "no-store",
      });
      if (res.status === 404 || res.status === 400) continue; // 模型名稱換了：試下一個
      if (!res.ok) return null; // 額度用完、暫時連不上：照原本的方式回
      const j = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const out = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      const v = JSON.parse(out.replace(/^```(?:json)?|```$/g, "").trim()) as { command?: string | null; meaning?: string };
      let command = typeof v.command === "string" ? v.command.replace(/\\n/g, "\n").trim().slice(0, 600) : null;
      // 留了沒填的字（「已轉金額」）：不能照著記
      if (command && /金額|數量|系列名稱|代購名稱|角色\*|角色\+/.test(command)) command = null;
      return { command: command || null, meaning: String(v.meaning ?? "").slice(0, 200) };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// ── 代購的收款通知整段貼上：「✅ 線上購得 ・護士吊飾娃-兔兔 x1（受注版）$515 …❌ 未購得…」 ──
// 可以在最前面或最後面加一句：「除了貼紙不要記」「貼紙不要記」「只記吊飾娃」；也可以加一行系列或代購名稱
/**
 * 一行寫好幾個角色，拆成一行一個：
 * 「護士吊飾娃（兔兔、師傅）$1140」→ 兩個 570（沒寫「/只」就是合計，平分）
 * 「護士吊飾娃兔兔＋師傅 $570/只」「醫生吊兔兔*1 醫生師傅*1 $590/只」→ 每個 570／590
 * 後面的角色沒寫種類（「＋師傅」）就沿用第一個的種類
 */
export function splitGroupLine(l: string): string[] {
  const PER = /\s*[/／]\s*(?:只|隻|個|件|款)\s*$/;
  const m = /^(.*?)\s*[$＄]\s*([\d,]+)\s*元?(\s*[/／]\s*(?:只|隻|個|件|款))?\s*$/.exec(l.replace(/^[・•●]\s*/, ""));
  if (!m) return [l];
  const left = m[1].trim();
  const price = Number(m[2].replace(/,/g, ""));
  const per = !!m[3];
  type P = { name: string; qty: number };
  let parts: P[] = [];
  const qOf = (x: string): P => {
    const q = /^(.*?)\s*[*＊xX×✕]\s*(\d+)\s*$/.exec(x.trim());
    return q ? { name: q[1].trim(), qty: Number(q[2]) } : { name: x.trim(), qty: 1 };
  };
  const g = /^(.*?)\s*[（(]([^）)]+)[）)]\s*$/.exec(left);
  if (g && !/[、,，+＋/／]/.test(g[2]) && !/受注|版|限定|預購|預約|現貨|再販/.test(g[2]) && g[1].trim().length >= 2) {
    // 「種類（角色）」一個角色：合成一個名稱（不然括號會被當成備註拿掉）
    const x = qOf(g[2]);
    return [`${g[1].trim()}${x.name}*${x.qty}$${price}`];
  }
  if (g && /[、,，+＋/／]/.test(g[2])) {
    // 「種類（角色、角色）」
    parts = g[2].split(/[、,，+＋/／]/).map((x) => qOf(x)).filter((x) => x.name).map((x) => ({ ...x, name: `${g[1].trim()}${x.name}` }));
  } else if (/[+＋]/.test(left) || /\S\s*[*＊]\s*\d+\s+\S/.test(left)) {
    // 「種類角色＋角色」「角色*1 角色*1」
    const raw = left.split(/\s*[+＋]\s*|\s+(?=[^\s*＊]+\s*[*＊]\s*\d)/).map(qOf).filter((x) => x.name);
    const first = raw[0]?.name ?? "";
    parts = raw.map((x, i) => {
      // 後面的只寫角色（比第一個短很多）：第一個的種類 + 這個角色
      if (i === 0 || x.name.length > 4 || first.length <= x.name.length + 1) return x;
      return { ...x, name: `${first.slice(0, first.length - x.name.length)}${x.name}` };
    });
  }
  if (parts.length < 2) return [l];
  const n = parts.reduce((a, x) => a + x.qty, 0);
  if (!per && price % n !== 0) return [l];
  const each = per ? price : price / n;
  return parts.map((x) => `${x.name}*${x.qty}$${each}`);
}

async function tryNotice(t: Tx, ev: BotEvent, owner: string, text: string): Promise<BotMessage[] | null> {
  const lines = text.split(/\r?\n/).map((x) => x.trim()).flatMap((l) => (/[$＄]/.test(l) && !/^[・•●]/.test(l) ? splitGroupLine(l) : [l]));
  // 官網格式「・名稱 x1（受注版）$515」；或代購自己打的明細「醫生兔兔受注$570」（沒有數量就是 1 個，要有「匯款／總金額／明細」這種字才算）
  const BUL = /^[・•●]\s*(.+?)\s*[xX×✕]\s*(\d+)\s*(?:[（(][^）)]*[）)])?\s*[$＄]\s*([\d,]+)/;
  // 自己打的「已付1585 留20賣貨便」「其他沒買到」也算（不然整段會被當成一行一個代購，拆錯）
  const loose = /匯款|總金額|明細|應付|已付|已轉|已匯|沒買到|未買到|沒搶到|留\s*\d+\s*元?\s*(?:走|用)?\s*賣貨便/.test(text);
  const PLAIN = /^[・•●]?\s*([^\s$＄：:][^$＄：:]*?)\s*(?:[xX×✕*]\s*(\d+))?\s*(?:[（(][^）)]*[）)])?\s*[$＄]\s*([\d,]+)\s*$/;
  const NOT_ITEM = /總|金額|運費|應付|匯款|已付|已轉|已匯|剩下|賣貨便/;
  const ITEM = { test: (l: string) => !!itemOf(l), exec: (l: string) => itemOf(l) };
  function itemOf(l: string): [string, string, string, string] | null {
    const m = BUL.exec(l);
    if (m) return [m[0], m[1], m[2], m[3]];
    if (!loose || NOT_ITEM.test(l)) return null;
    const p = PLAIN.exec(l);
    return p ? [p[0], p[1], p[2] ?? "1", p[3]] : null;
  }
  if (lines.filter((l) => ITEM.test(l)).length < 2) return null;
  type It = { name: string; key: string; qty: number; price: number };
  const got: It[] = [];
  const missed: string[] = [];
  let section: "got" | "missed" = "got";
  for (const l of lines) {
    const m = ITEM.exec(l);
    if (!m) {
      if (/未購得|沒買到|未買到|未搶到|沒搶到|❌/.test(l)) section = "missed";
      else if (/購得|買到|搶到|✅/.test(l)) section = "got";
      else if (section === "missed" && /^[・•●]/.test(l) && /[xX×✕]\s*\d|抽/.test(l)) missed.push(l.replace(/^[・•●]\s*/, ""));
      continue;
    }
    // 受注／受注版是同一個商品（只是出貨比較晚）
    const name = m[1].replace(/[（(][^）)]*[）)]/g, "").replace(/受注版?/g, "").replace(/\s+/g, "").trim();
    const key = name.replace(/[-－–]/g, "");
    if (section === "got") got.push({ name, key, qty: Number(m[2]), price: Number(m[3].replace(/,/g, "")) });
    else missed.push(name);
  }
  if (!got.length) return null;
  // 要記哪些：「除了貼紙不要記」「貼紙不要記」「不要記貼紙」「只記吊飾娃」
  const words = (x: string) => x.split(/[、,，和跟及/／\s]+/).map((w) => w.trim()).filter((w) => w && !/^(其他|其餘|都|的|全部)$/.test(w));
  const only = /只(?:要)?記\s*([^\n。！!]+?)(?:就好|而已|\n|。|$)/.exec(text);
  const ex = /除了\s*([^\n，,。]+?)\s*(?:以外|之外)?\s*(?:都)?(?:不要記|不記|不用記)/.exec(text) ?? /([^\s\n，,。]+?)\s*(?:不要記|不記|不用記)/.exec(text) ?? /(?:不要記|不記|不用記)\s*([^\n，,。]+)/.exec(text);
  const inc = only ? words(only[1]) : [];
  const exc = !only && ex ? words(ex[1].replace(/^除了/, "")) : [];
  const keep = got.filter((i) => (inc.length ? inc.some((w) => i.name.includes(w)) : !exc.some((w) => i.name.includes(w))));
  const drop = got.filter((i) => !keep.includes(i));
  if (!keep.length) return [{ text: "照你說的，這張通知裡沒有要記的商品。" }];
  // 系列：通知裡「」的團名，或前三行裡寫的系列名稱（取最長的）
  const cats = await activeCats(t);
  const title = /「([^」]+)」/.exec(text)?.[1] ?? "";
  const tk = normalizeKey(title);
  const head = lines.slice(0, 3).map((l) => normalizeKey(l));
  let cat = cats.filter((c) => { const n = normalizeKey(c.name); return n.length >= 2 && (tk.includes(n) || head.some((h) => h === n || h.startsWith(n))); }).sort((a, b) => b.name.length - a.name.length)[0] ?? null;
  if (!cat) {
    // 沒寫全名：①上面寫的是系列名稱的一部分（「藝妓和服」→「藝妓&和服 本舖限定」）②看商品在哪個系列對得到最多
    const nk = (x: string) => normalizeKey(x).replace(/[&＆+＋]/g, "");
    const heads = lines.slice(0, 3).filter((l) => l && !ITEM.test(l)).flatMap((l) => [l, ...l.split(/\s+/)]).map(nk).filter((h) => h.length >= 2);
    const part = cats.filter((c) => { const n = nk(c.name); return n.length >= 2 && heads.some((h) => n.includes(h)); });
    const pool = part.length ? part : cats;
    const keys = keep.map((i) => i.key);
    const score = await Promise.all(pool.map(async (c) => (await matchProductNames(t, c.id, keys)).filter(Boolean).length));
    const best = Math.max(0, ...score);
    const top = pool.filter((_, i) => score[i] === best);
    if (best > 0 && top.length === 1) cat = top[0];
    else if (part.length === 1) cat = part[0];
    else {
      // 分不出來或都對不到：給你選現有的系列，或直接新建（名稱用通知上的團名）
      const like = best > 0 ? top : part;
      const ask = (like.length ? like : cats).slice(0, 11);
      const newName = (title.replace(/^\s*\d{3,4}\s*/, "").replace(/的?(購買|收款|線上).*$/, "").trim() || lines.slice(0, 3).find((l) => l && !ITEM.test(l) && l.length <= 20 && !/[「」✅❌：:$＄]/.test(l)) || "").slice(0, 30);
      await putJson(t, `linebot:seriesfix:${ev.lineUserId}`, { text, eventId: ev.eventId, at: Date.now() });
      if (newName) await putJson(t, `linebot:noticenew:${ev.lineUserId}`, { text, eventId: ev.eventId, name: newName, at: Date.now() });
      const msg = like.length > 1 ? "看得懂這是收款通知，是哪個系列的？" : "看得懂這是收款通知，但對不到現有的系列。選一個，或新建一個：";
      return [{ text: `${msg}\n（下次在最前面寫系列名稱的一部分就好，例：和服）`, quick: [...ask.map((c) => ({ label: cut(c.name, 20), data: `sfix|${c.id}` })), ...(newName ? [{ label: cut(`新建「${newName}」`, 20), data: "nnew|ask" }] : [])] }];
    }
  }
  // 代購：通知裡出現的代購名稱（或記住的簡稱）
  const sup = (await t.supplier.findMany({ select: { name: true } })).map((x) => x.name).filter((n) => !junkAgent(n));
  const full = normalizeKey(text);
  let agent: string | null = sup.filter((n) => normalizeKey(n).length >= 2 && full.includes(normalizeKey(n))).sort((a, b) => b.length - a.length)[0] ?? null;
  if (!agent) {
    for (const w of words(lines.slice(0, 3).join(" "))) {
      const a = await agentExact(t, w);
      if (a) {
        agent = a;
        break;
      }
    }
    if (!agent) {
      const alias = /([^\s，,。！!；;：:、]{2,8})無法協助|([^\s，,。！!；;：:、]{2,8})傳的/.exec(text);
      if (alias) agent = await agentExact(t, (alias[1] ?? alias[2]) as string);
    }
  }
  if (!agent) {
    // 上面自己寫的一行代購名稱（新的代購也可以）：「診所／星願／・護士吊飾娃…」
    // 系列那行不算（「診所」對到「診所系列」：一個包含另一個也是系列）
    const isCatLine = (l: string) => { const a = normalizeKey(l); const c = cat ? normalizeKey(cat.name) : ""; return !!c && !!a && (a === c || (a.length >= 2 && (c.includes(a) || a.includes(c)))); };
    const headLine = lines.slice(0, 3).find((l) => l && !ITEM.test(l) && l.length <= 12 && !/[「」✅❌：:$＄]/.test(l) && !isCatLine(l));
    // 簡稱（例：yy → YY Select）：給你選，選過以後就記住
    if (headLine) agent = await agentOf(t, headLine, { owner, allowNew: true, newAgents: ev.newAgents });
  }
  if (!cat || !agent) {
    return [{ text: `看得懂這是收款通知，但${!cat ? "不知道是哪個系列" : ""}${!cat && !agent ? "、" : ""}${!agent ? "不知道是哪個代購" : ""}。\n請在最前面加一行再貼上，例：\n診所 星願 除了貼紙不要記` }];
  }
  // 名稱開頭是別的系列的（例：診所明細裡的「9090景品」）：分開記
  const others = cats.filter((c) => c.id !== cat.id && normalizeKey(c.name).length >= 2);
  const otherOf = (i: It) => others.filter((c) => normalizeKey(i.name).startsWith(normalizeKey(c.name))).sort((a, b) => b.name.length - a.name.length)[0] ?? null;
  const extraMap = new Map<string, { cat: { id: string; name: string }; items: It[] }>();
  for (const i of [...keep]) {
    const oc = otherOf(i);
    if (!oc) continue;
    keep.splice(keep.indexOf(i), 1);
    const short = { ...i, key: i.key.slice(oc.name.length) || i.key, name: i.name.slice(oc.name.length) || i.name };
    const g = extraMap.get(oc.id) ?? { cat: oc, items: [] };
    g.items.push(short);
    extraMap.set(oc.id, g);
  }
  const extraGroups = [...extraMap.values()];
  if (!keep.length && extraGroups.length) return [{ text: `這張通知的商品都是「${extraGroups.map((g) => g.cat.name).join("、")}」的，請在最前面改寫那個系列名稱再貼一次。` }];
  const totalM = /總金額[^\n\d]*([\d,]+)/.exec(text);
  // 「幫我匯款4065 剩下40賣貨便」：先不記付款，提示匯完怎麼傳
  const payAsk = /匯款[^\d\n]*([\d,]+)/.exec(text);
  const restM = /剩(?:下)?\s*([\d,]+)\s*(?:元)?\s*(?:走|用)?\s*賣貨便/.exec(text);
  const agentName = agent.replace(/\s+/g, "");
  const hint = payAsk ? `匯完傳：${agentName}${extraGroups.length ? "" : ` ${cat.name}`} 已轉${payAsk[1].replace(/,/g, "")}${restM ? ` 留${restM[1].replace(/,/g, "")}賣貨便` : ""}` : undefined;
  const ship = /日本[^\n]*運費[^\n$＄\d]*[$＄]\s*([\d,]+)/.exec(text);
  const shipAll = ship ? Number(ship[1].replace(/,/g, "")) : 0;
  const due = /應付金額[^\n$＄\d]*[$＄]\s*([\d,]+)/.exec(text);
  // 自己加的「已付4330」：一起記
  const paidM = /(?:^|\n)\s*(?:已付|已轉|已匯)(?:款|帳)?\s*[$＄]?\s*([\d,]+)/.exec(text);
  const paid = paidM && !extraGroups.length ? Number(paidM[1].replace(/,/g, "")) : 0;
  // 自己加的「留20賣貨便」：全部匯款扣掉 20，剩下的走賣貨便結帳（代購寫的「幫我匯款…剩下40賣貨便」只提示、不記）
  const keepM = !payAsk && !extraGroups.length ? /留\s*([\d,]+)\s*元?\s*(?:走|用)?\s*賣貨便/.exec(text) : null;
  const keep20 = keepM ? ` 留${keepM[1].replace(/,/g, "")}賣貨便` : "";
  // 「不含二補，商品抵台秤重後會再另外通知」：標需二補
  const need2 = /二補/.test(text);
  // 跟帳上對：預定時已經記過的不重複記；沒買到、帳上有的砍單
  const missedItems = missed.map((m) => {
    const q = /[xX×✕]\s*(\d+)/.exec(m);
    const nm = m.replace(/\s*[xX×✕]\s*\d+.*$/, "").replace(/[（(][^）)]*[）)]/g, "").replace(/受注版?/g, "").replace(/\s+/g, "");
    return { label: m, key: nm.replace(/[-－–]/g, ""), qty: q ? Number(q[1]) : 1 };
  });
  // 「其他都沒買到」「其餘未購得」：帳上預定、這次沒列到的都砍（只寫「除了貼紙不要記」時不算，那些是不要記、不是沒買到）
  const restMissed = /(其他|其餘|其它|剩下|剩餘|剩的|其他的)\s*(的)?\s*(都|全部|全)?\s*(沒有?買到|未買到|未購得|沒搶到|沒有搶到|被砍|砍單|砍掉)/.test(text) && !drop.length;
  const rc = await noticeReconcile(t, { owner, agent, categoryId: cat.id, bought: keep.map((i) => ({ key: i.key, qty: i.qty })), missed: missedItems.map((m) => ({ key: m.key, qty: m.qty })), restMissed });
  const adds = keep.map((i, n) => ({ ...i, add: rc.bought[n].add, already: rc.bought[n].already, hit: rc.bought[n].name })).filter((i) => i.add > 0);
  const anyOld = rc.bought.some((b) => b.already > 0);
  // 之前已經記過：運費不再加一筆；帳上的運費跟通知不一樣就改成通知的
  const jpShip = anyOld ? 0 : shipAll;
  const jpFix = anyOld && shipAll > 0 && rc.oldJp !== shipAll ? shipAll : 0;
  const goods = adds.reduce((a, i) => a + i.price * i.add, 0);
  const goodsAll = keep.reduce((a, i) => a + i.price * i.qty, 0);
  const dropSum = drop.reduce((a, i) => a + i.price * i.qty, 0);
  const canonical = adds.length ? `${agentName} ${adds.map((i) => `${i.key}${i.price}*${i.add}`).join(" ")}${paid ? ` 已轉${paid}` : ""}${keep20}${need2 ? " 需二補" : ""}` : "";
  const extras = extraGroups.map((g) => ({ catId: g.cat.id, name: g.cat.name, canonical: `${agentName} ${g.items.map((i) => `${i.key}${i.price}*${i.qty}`).join(" ")}${need2 ? " 需二補" : ""}` }));
  const extraSum = extraGroups.reduce((a, g) => a + g.items.reduce((b, i) => b + i.price * i.qty, 0), 0);
  // 沒有新記的商品又寫了已付：記完砍單再記付款
  const payAfter = !adds.length && (paid || keep20) ? `${cat.name} ${agentName} ${paid ? `已轉${paid}` : "其餘已匯款"}${keep20}` : undefined;
  await putJson(t, `linebot:notice:${ev.lineUserId}`, { canonical, catId: cat.id, jpShip, eventId: ev.eventId, at: Date.now(), extras, hint, cuts: rc.cuts, agent, payAfter, jpFix, newAgents: ev.newAgents ?? [] });
  const body: Record<string, unknown>[] = [tx_(`買到的（${keep.length} 項）`, { size: "xs", color: MUTE, weight: "bold" })];
  // 對到帳上的商品名稱一起列出來，庫存照這個名字算；對不到的記下來時會讓你選
  for (const [n, i] of keep.entries()) {
    const b = rc.bought[n];
    body.push(pair(`${i.name} × ${i.qty}`, nt(i.price * i.qty), { size: "sm" }));
    const note = !b.name ? "→ 對不到，記下來時會讓你選" : b.already >= i.qty ? `→ ${b.name}（預定時記過了，不重複記）` : b.already > 0 ? `→ ${b.name}（記過 ${b.already} 個，再記 ${b.add} 個）` : `→ ${b.name}（新記）`;
    body.push(tx_(note, { size: "xxs", color: b.name ? MUTE : WARN }));
  }
  if (shipAll) body.push(pair(jpShip ? "日本境內運費平攤" : jpFix ? `日本境內運費（帳上 ${nt(rc.oldJp)} → 改成）` : "日本境內運費（之前記過，不重複記）", nt(shipAll), { size: "sm", color: jpFix ? WARN : MUTE }, { color: jpFix ? WARN : MUTE }));
  if (drop.length) {
    body.push(sep());
    body.push(tx_(`不記的（${exc.length ? `有「${exc.join("、")}」的` : `不是「${inc.join("、")}」的`}）`, { size: "xs", color: MUTE, weight: "bold" }));
    for (const i of drop) body.push(pair(`${i.name} × ${i.qty}`, nt(i.price * i.qty), { size: "sm", decoration: "line-through", color: MUTE }, { color: MUTE }));
  }
  for (const g of extraGroups) {
    body.push(sep());
    body.push(tx_(`別的系列：${g.cat.name}（記完這筆再接著記）`, { size: "xs", color: MUTE, weight: "bold" }));
    for (const i of g.items) body.push(pair(`${i.name} × ${i.qty}`, nt(i.price * i.qty), { size: "sm" }));
  }
  if (rc.cuts.length) {
    body.push(sep());
    body.push(tx_("沒買到、帳上有 → 會砍單", { size: "xs", color: BAD, weight: "bold" }));
    for (const c of rc.cuts) body.push(pair(`${c.name} × ${c.qty}`, "砍單", { size: "sm", decoration: "line-through", color: MUTE }, { color: BAD }));
  }
  if (rc.missedFree.length) {
    body.push(sep());
    body.push(tx_("代購沒買到（帳上沒有，不用處理）", { size: "xs", color: MUTE, weight: "bold" }));
    for (const m of missedItems.filter((x) => rc.missedFree.includes(x.key))) body.push(tx_(m.label, { size: "xs", color: MUTE }));
  }
  body.push(sep("lg"));
  // 帳上已經有這個代購、這系列還沒付清的錢，但一個都沒對到：很可能是同一批，提醒不要重複記
  if (!anyOld && rc.oldDue > 0 && adds.length) body.push({ type: "box", layout: "vertical", backgroundColor: "#FBEAEA", cornerRadius: "8px", paddingAll: "8px", margin: "md", contents: [tx_(`注意：${agent} 在「${cat.name}」已經有一筆還沒付清的帳 NT$${nt(rc.oldDue)}。如果是同一批，請按「取消」，不要再記一次。`, { size: "xs", color: BAD, wrap: true })] });
  if (anyOld) body.push(pair("通知上的商品", `NT$ ${nt(goodsAll + shipAll)}`, { size: "sm" }, { size: "sm" }));
  body.push(pair(anyOld ? "這次新記的應付" : "記下來的應付", `NT$ ${nt(goods + jpShip)}`, { weight: "bold" }, { weight: "bold" }));
  if (paid) body.push(pair("已轉", `NT$ ${nt(paid)}`));
  if (need2) body.push(tx_(`不含二補：會標「需二補」，之後通知了傳「${agent} 二補金額」`, { size: "xxs", color: WARN, margin: "sm" }));
  if (extraSum) body.push(pair(`加上別的系列`, `NT$ ${nt(goods + jpShip + extraSum)}`, { size: "sm" }, { size: "sm" }));
  if (totalM) {
    const tt = Number(totalM[1].replace(/,/g, ""));
    const mine2 = goodsAll + shipAll + extraSum + dropSum;
    body.push(pair("通知上寫總金額", `NT$ ${nt(tt)}${tt === mine2 ? "（對得上）" : `（差 ${nt(Math.abs(tt - mine2))}）`}`, { size: "xs", color: MUTE }, { size: "xs", color: tt === mine2 ? MUTE : WARN }));
  }
  if (hint) body.push(tx_(`還沒記付款。${hint}`, { size: "xxs", color: WARN, margin: "sm", wrap: true }));
  if (due) body.push(pair("通知上寫要付", `NT$ ${due[1]}`, { size: "xs", color: MUTE }, { size: "xs", color: MUTE }));
  if (dropSum) body.push(tx_(`沒記的 NT$${nt(dropSum)} 不在帳上；付款時記「已轉」照實際匯出的金額就好`, { size: "xxs", color: MUTE, margin: "sm" }));
  if (!adds.length && !rc.cuts.length && !extraGroups.length && !paid && !jpFix) return [{ text: `這張通知的商品，${agent} 在「${cat.name}」都已經記過了，沒有要改的。`, flex: bubble(`收款通知・${cat.name}`, agent, body, [linkBtn("知道了", { type: "postback", data: "notice|no", displayText: "知道了" })]) }];
  return [
    {
      text: `收款通知：${cat.name}｜${agent}\n新記：${adds.map((i) => `${i.name}×${i.add}`).join("、") || "（沒有）"}${rc.cuts.length ? `\n砍單：${rc.cuts.map((c) => `${c.name}×${c.qty}`).join("、")}` : ""}${extraGroups.map((g) => `\n${g.cat.name}（接著記）：${g.items.map((i) => `${i.name}×${i.qty}`).join("、")}`).join("")}${drop.length ? `\n不記：${drop.map((i) => i.name).join("、")}` : ""}\n${anyOld ? "這次新記的應付" : "記下來的應付"} ${nt(goods + jpShip)}`,
      flex: bubble(`收款通知・${cat.name}`, agent, body, [linkBtn("記下來", { type: "postback", data: "notice|yes", displayText: "記下來" }), linkBtn("取消", { type: "postback", data: "notice|no", displayText: "取消" })]),
    },
  ];
}
