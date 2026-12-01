// 採購帳：照記事本寫法一行一個代購 → 建採購團、記付款；❌ KOCA 上架、✅ 已賣；可以復原
import { beforeEach, describe, expect, it } from "vitest";
import { prisma, tx } from "@/server/db";
import { actor, resetDb } from "../helpers";
import { ensureDefaultOperators } from "@/server/services/operators";
import { saveCategory, createProduct } from "@/server/services/catalog";
import { commitLedger, ledgerView, previewLedger, setStatus, undoLedger, type CommitLine } from "@/server/services/ledger";
import { checkIntegrity } from "@/server/services/integrity";

const NOTE = `吉伊卡哇 診所系列已轉帳

栗子 醫生 兔兔 師傅 護士 兔兔 已轉1630
20賣貨便

飯鍋 護士兔兔 甲蟲458 已轉988

讀品交易所  醫生兔兔*2  ❌小甲蟲❌
已付1900 20賣貨便

91._.  醫生兔兔 已轉540 需二補

❌為Koca已上架商品`;

let cat: string;
beforeEach(async () => {
  await resetDb();
  await tx(async (t) => {
    await ensureDefaultOperators(t);
    cat = (await saveCategory(t, actor, null, { name: "診所系列" })).id;
    for (const [n, c] of [["醫生兔兔", 540], ["醫生師傅", 540], ["護士兔兔", 530], ["護士獅薩", 530], ["小甲蟲", 420]] as const)
      await createProduct(t, actor, { name: n, categoryIds: [cat], estCostTwd: c, salePriceTwd: 780 });
  });
});

const toCommit = (lines: Awaited<ReturnType<typeof previewLedger>>["lines"]): CommitLine[] =>
  lines.map((l) => ({ agent: l.agent, raw: l.raw, paid: l.paid, ship: l.ship, extra2: l.extra2, need2: l.need2, items: l.items.map((i) => ({ productId: i.productId, newName: i.productId ? null : i.text, qty: i.qty, price: i.price, mark: i.mark })) }));

describe("採購帳", () => {
  it("看得懂記事本：分開打的「醫生 兔兔」、簡寫、單價、❌、接在下一行的金額", async () => {
    const pv = await tx((t) => previewLedger(t, { categoryId: cat, text: NOTE }));
    expect(pv.lines.map((l) => l.agent)).toEqual(["栗子", "飯鍋", "讀品交易所", "91._."]);
    const [a, b, c, d] = pv.lines;
    expect(a.items.map((i) => i.productName)).toEqual(["醫生兔兔", "醫生師傅", "護士兔兔"]);
    expect([a.total, a.paid, a.ship]).toEqual([540 + 540 + 530 + 20, 1630, 20]);
    expect(b.items.map((i) => [i.productName, i.price])).toEqual([["護士兔兔", 530], ["小甲蟲", 458]]);
    expect(b.total).toBe(988);
    expect(c.items.map((i) => [i.productName, i.qty, i.mark])).toEqual([["醫生兔兔", 2, null], ["小甲蟲", 1, "koca"]]);
    expect([c.total, c.paid]).toEqual([540 * 2 + 420 + 20, 1900]);
    expect(d.need2).toBe(true);
    expect(pv.ignored).toEqual(["吉伊卡哇 診所系列已轉帳", "❌為Koca已上架商品"]);
  });

  it("記下來：一行一團、付款、KOCA；頁面算應付／已轉／還要轉；可以復原", async () => {
    const pv = await tx((t) => previewLedger(t, { categoryId: cat, text: NOTE }));
    const r = await tx((t) => commitLedger(t, actor, { categoryId: cat, owner: "op_a", lines: toCommit(pv.lines), idemKey: "ledger-test-0001" }));
    expect(r.batchIds).toHaveLength(4);
    expect(r.orderIds).toHaveLength(1);
    // 重送不重複
    const again = await tx((t) => commitLedger(t, actor, { categoryId: cat, owner: "op_a", lines: toCommit(pv.lines), idemKey: "ledger-test-0001" }));
    expect(again.batchIds).toEqual(r.batchIds);
    const v = await tx((t) => ledgerView(t, { categoryId: cat, owner: "op_a" }));
    expect(v.rows.map((x) => [x.agent, x.total, x.paid])).toEqual([["栗子", 1630, 1630], ["飯鍋", 988, 988], ["讀品交易所", 1520, 1900], ["91._.", 540, 540]]);
    expect(v.totals.overAgents).toEqual(["讀品交易所"]);
    const kk = v.chars.find((c) => c.name === "小甲蟲")!;
    expect([kk.bought, kk.koca, kk.sold]).toEqual([2, 1, 0]);
    // KOCA 上架 → 已賣 → 改回在手上
    const row = v.rows.find((x) => x.agent === "讀品交易所")!;
    const it = row.items.find((i) => i.name === "小甲蟲")!;
    await tx((t) => setStatus(t, actor, { owner: "op_a", batchItemId: it.id, productId: it.productId, qty: 1, to: "sold", price: 800, categoryId: cat }));
    let v2 = await tx((t) => ledgerView(t, { categoryId: cat, owner: "op_a" }));
    expect(v2.chars.find((c) => c.name === "小甲蟲")).toMatchObject({ koca: 0, sold: 1 });
    await tx((t) => setStatus(t, actor, { owner: "op_a", batchItemId: it.id, productId: it.productId, qty: 1, to: "hand", price: null, categoryId: cat }));
    v2 = await tx((t) => ledgerView(t, { categoryId: cat, owner: "op_a" }));
    expect(v2.chars.find((c) => c.name === "小甲蟲")).toMatchObject({ koca: 0, sold: 0 });
    // 別人看不到
    expect((await tx((t) => ledgerView(t, { categoryId: cat, owner: "op_b" }))).rows).toHaveLength(0);
    expect(await checkIntegrity(prisma)).toEqual([]);
    await tx((t) => undoLedger(t, actor, r));
    expect((await tx((t) => ledgerView(t, { categoryId: cat, owner: "op_a" }))).rows).toHaveLength(0);
    expect(await checkIntegrity(prisma)).toEqual([]);
  });

  it("沒建過的角色：照打的名字新建到這個系列", async () => {
    const pv = await tx((t) => previewLedger(t, { categoryId: cat, text: "星願 醫生烏薩奇600 已轉600" }));
    expect(pv.lines[0].items[0]).toMatchObject({ status: "new", productId: null, text: "醫生烏薩奇", price: 600 });
    await tx((t) => commitLedger(t, actor, { categoryId: cat, owner: "op_a", lines: toCommit(pv.lines), idemKey: "ledger-test-0002" }));
    const p = await prisma.product.findFirst({ where: { name: "醫生烏薩奇" }, include: { categories: true } });
    expect(p?.categories.map((c) => c.categoryId)).toEqual([cat]);
  });
});

describe("採購帳：賣貨便上架", () => {
  it("⭕＝賣貨便上架；可以移到 KOCA；賣掉照上架的地方", async () => {
    const pv = await tx((t) => previewLedger(t, { categoryId: cat, text: "QQ 醫生兔兔*2⭕ ❌小甲蟲 已轉1500" }));
    expect(pv.lines[0].items.map((i) => i.mark)).toEqual(["myship", "koca"]);
    const a = actor;
    await tx((t) => commitLedger(t, a, { categoryId: cat, owner: "op_a", lines: toCommit(pv.lines), idemKey: "myship-1234" }));
    let v = await tx((t) => ledgerView(t, { categoryId: cat, owner: "op_a" }));
    const doc = () => v.chars.find((c) => c.name === "醫生兔兔")!;
    expect([doc().myship, doc().koca, doc().left]).toEqual([2, 0, 2]); // 上架中還是自己的庫存（跟庫存頁一樣）
    const bi = v.rows[0].items.find((i) => i.name === "醫生兔兔")!;
    // 一隻移到 KOCA
    await tx((t) => setStatus(t, a, { owner: "op_a", batchItemId: bi.id, productId: bi.productId, qty: 1, to: "koca", price: null, categoryId: cat }));
    v = await tx((t) => ledgerView(t, { categoryId: cat, owner: "op_a" }));
    expect([doc().myship, doc().koca]).toEqual([1, 1]);
    // 賣掉 2 隻：兩邊上架的都轉已賣，通路照原本的
    await tx((t) => setStatus(t, a, { owner: "op_a", batchItemId: bi.id, productId: bi.productId, qty: 2, to: "sold", price: 800, categoryId: cat }));
    v = await tx((t) => ledgerView(t, { categoryId: cat, owner: "op_a" }));
    expect([doc().myship, doc().koca, doc().sold, doc().left]).toEqual([0, 0, 2, 0]);
    const chans = await prisma.order.findMany({ where: { cancelledAt: null, confirmation: "CONFIRMED" }, select: { salesChannel: true } });
    expect(chans.map((c) => c.salesChannel).sort()).toEqual(["KOCA", "賣貨便"]);
    expect(await checkIntegrity(prisma)).toEqual([]);
  });
});

describe("採購帳：加號、單價*數量、每隻都", () => {
  it("醫生兔兔 750*2+醫生師傅720*1+護士兔兔*1、師傅*2、吉伊*3每隻都580", async () => {
    const pv = await tx((t) => previewLedger(t, { categoryId: cat, text: "QQ 醫生兔兔 750*2+醫生師傅720*1+護士兔兔*1、師傅*2、吉伊*3每隻都580" }));
    expect(pv.lines[0].items.map((i) => [i.productName ?? i.text, i.qty, i.price])).toEqual([["醫生兔兔", 2, 750], ["醫生師傅", 1, 720], ["護士兔兔", 1, 530], ["醫生師傅", 2, 540], ["吉伊", 3, 580]]);
    expect(pv.lines[0].total).toBe(1500 + 720 + 530 + 1080 + 1740);
    expect(pv.lines[0].noAgent).toBe(false);
    const bad = await tx((t) => previewLedger(t, { categoryId: cat, text: "醫生兔兔 750*2+醫生師傅720*1" }));
    expect(bad.lines[0].noAgent).toBe(true);
  });
});
