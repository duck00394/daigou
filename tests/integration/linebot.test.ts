// LINE 記帳機器人：綁定、自動記、對不到先問、復原、只看自己的庫存、沒綁定不理
import { beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { prisma, tx } from "@/server/db";
import { actor, resetDb } from "../helpers";
import { ensureDefaultOperators } from "@/server/services/operators";
import { saveCategory, createProduct } from "@/server/services/catalog";
import { createBindCode, handleEvent, listBindings, verifyLineSignature, type BotMessage } from "@/server/services/linebot";
import { ledgerView } from "@/server/services/ledger";
import { checkIntegrity } from "@/server/services/integrity";

let cat: string;
let jing: string;
let chen: string;
let n = 0;
const send = (uid: string, text: string) => tx((t) => handleEvent(t, { lineUserId: uid, eventId: `ev${++n}`, text }, "https://x"));
const tap = (uid: string, data: string) => tx((t) => handleEvent(t, { lineUserId: uid, eventId: `ev${++n}`, postback: data }, "https://x"));
const first = (m: BotMessage[] | null) => m?.[0] ?? { text: "", quick: [] };

beforeEach(async () => {
  await resetDb();
  await tx(async (t) => {
    await ensureDefaultOperators(t);
    const ops = await t.operator.findMany({ orderBy: { sortOrder: "asc" } });
    [jing, chen] = [ops[0].id, ops[1].id];
    cat = (await saveCategory(t, actor, null, { name: "診所系列" })).id;
    for (const [nm, c] of [["醫生兔兔", 540], ["醫生師傅", 540], ["護士兔兔", 530], ["小甲蟲", 420]] as const) await createProduct(t, actor, { name: nm, categoryIds: [cat], estCostTwd: c, salePriceTwd: 780 });
  });
});

async function bindAs(uid: string, op: string) {
  const { code } = await tx((t) => createBindCode(t, actor, op));
  return send(uid, `綁定 ${code}`);
}

describe("LINE 記帳機器人", () => {
  it("簽章", () => {
    const sig = createHmac("sha256", "s3cret").update("{}").digest("base64");
    expect(verifyLineSignature("s3cret", "{}", sig)).toBe(true);
    expect(verifyLineSignature("s3cret", "{ }", sig)).toBe(false);
    expect(verifyLineSignature("s3cret", "{}", null)).toBe(false);
  });

  it("沒綁定不理；綁定碼只能用一次", async () => {
    expect(await send("U1", "庫存")).toBeNull();
    const { code } = await tx((t) => createBindCode(t, actor, jing));
    expect(first(await send("U1", `綁定 ${code}`)).text).toContain("綁好了");
    expect(first(await send("U2", `綁定 ${code}`)).text).toContain("不對或過期");
    expect((await tx((t) => listBindings(t, jing))).length).toBe(1);
  });

  it("傳採購帳自動記成自己的；復原；庫存只看自己的", async () => {
    await bindAs("U1", jing);
    await bindAs("U2", chen);
    const r = first(await send("U1", "診所系列\n讀品 醫生兔兔*2 ❌小甲蟲 已付1900 20賣貨便"));
    expect(r.text).toContain("記好了：診所系列");
    expect(r.text).toContain("應付 1,520");
    expect(r.text).toContain("多轉 380");
    const v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows.length).toBe(1);
    expect(v.chars.find((c) => c.name === "小甲蟲")?.koca).toBe(1);
    expect((await tx((t) => ledgerView(t, { categoryId: cat, owner: chen }))).rows.length).toBe(0);
    // 同系列可以不寫第一行
    expect(first(await send("U1", "飯鍋 護士兔兔 已轉530")).text).toContain("記好了");
    // 庫存
    const s = first(await send("U1", "庫存")).text;
    expect(s).toContain("【診所系列】");
    expect(s).toContain("醫生兔兔 庫存2");
    expect(first(await send("U2", "庫存")).text).toContain("還沒有記過");
    expect(first(await send("U1", "庫存 醫生")).text).toContain("醫生兔兔");
    // 復原
    const undo = /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(r.flex))![1];
    expect(JSON.stringify(r.flex)).toContain("打開 APP 看");
    expect(first(await tap("U2", undo)).text).toContain("找不到"); // 別人不能復原
    expect(first(await tap("U1", undo)).text).toContain("復原了");
    expect((await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }))).rows.length).toBe(1);
  });

  it("沒有的系列、沒有的角色：先問，選了才記；選現有的會記成別名", async () => {
    await bindAs("U1", jing);
    const a = first(await send("U1", "野餐系列\nQQ 吉伊 已轉500"));
    expect(a.text).toContain("沒有「野餐系列」");
    expect(await prisma.purchaseBatch.count()).toBe(0);
    const k = first(await tap("U1", "cat|new"));
    expect(k.text).toContain("是哪一種");
    const store = k.quick!.find((q) => q.label === "店舖限定")!.data!;
    const b = first(await tap("U1", store));
    expect(b.text).toContain("還沒有：吉伊");
    expect((await prisma.category.findFirst({ where: { name: "野餐系列" } }))?.type).toBe("STORE_LIMITED");
    const c = first(await tap("U1", b.quick!.find((q) => q.label === "全部新建")!.data!));
    expect(c.text).toContain("記好了：野餐系列");
    expect(await prisma.product.count({ where: { name: "吉伊" } })).toBe(1);
    // 打錯字選現有的 → 記別名
    const d = first(await send("U1", "診所系列\n飯鍋 小甲虫 已轉420"));
    const pick = d.quick!.find((q) => q.label === "小甲蟲");
    if (pick) {
      expect(first(await tap("U1", pick.data!)).text).toContain("記好了");
      expect(await prisma.productAlias.count({ where: { alias: "小甲虫" } })).toBe(1);
    } else {
      expect(d.text).toContain("記好了"); // 簡繁轉換後直接認得
    }
    // 取消
    first(await send("U1", "新系列X\nAA 某某 已轉1"));
    expect(first(await send("U1", "取消")).text).toContain("不記了");
  });
});

describe("LINE 記帳機器人：沒買到、退款", () => {
  it("QQ 醫生師傅沒買到 → 砍掉、算出代購要退；QQ 已退款 → 付清；都能復原", async () => {
    await bindAs("U1", jing);
    await send("U1", "診所系列\nQQ 醫生兔兔 醫生師傅 ❌小甲蟲 已轉1500");
    const c = first(await send("U1", "QQ 醫生師傅沒買到"));
    expect(c.text).toContain("醫生師傅×1 沒買到");
    expect(c.text).toContain("代購要退 540"); // 540+540+420=1500 → 960
    let v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].cut.map((x) => x.name)).toEqual(["醫生師傅"]);
    // 有上架的被砍：上架一起取消
    first(await send("U1", "QQ 小甲蟲 砍單"));
    v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.chars.find((x) => x.name === "小甲蟲")).toBeUndefined();
    expect(first(await send("U1", "QQ 已退款2000")).text).toContain("只需要退");
    const r = first(await send("U1", "QQ以退款960"));
    expect(r.text).toContain("付清");
    v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect([v.rows[0].total, v.rows[0].paid]).toEqual([540, 540]);
    // 復原退款
    const undo = /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(r.flex))![1];
    expect(first(await tap("U1", undo)).text).toContain("退款刪掉");
    v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].paid).toBe(1500);
    expect(first(await send("U1", "QQ 吉伊沒買到")).text).toContain("沒有「吉伊」");
    expect(await checkIntegrity(prisma)).toEqual([]);
  });
});

describe("LINE 記帳機器人：庫存寫法、改記帳寫法", () => {
  it("「診所 庫存」「診所庫存」也是查庫存；已賣算 APP 賣掉的；改寫法馬上生效", async () => {
    await bindAs("U1", jing);
    await send("U1", "診所系列\nQQ 醫生兔兔*2 ✅醫生師傅 已轉1620");
    for (const q of ["診所 庫存", "診所庫存", "庫存診所"]) {
      const r = first(await send("U1", q));
      expect(r.text).toContain("【診所系列】庫存 2・客人訂 1");
      expect(r.text).not.toContain("醫生師傅"); // 庫存 0 的不列
      expect(JSON.stringify(r.flex)).toContain("客人訂");
    }
    // 改寫法：⭐＝KOCA 上架、「匯了」＝已轉、「沒貨」＝沒買到
    const { setLedgerRules } = await import("@/server/services/ledger");
    const { DEFAULT_RULES } = await import("@/lib/ledger-parse");
    await tx((t) => setLedgerRules(t, actor, { ...DEFAULT_RULES, koca: ["⭐"], paid: ["匯了"], cut: ["沒貨"] }));
    const r = first(await send("U1", "飯鍋 ⭐小甲蟲 護士兔兔 匯了950"));
    expect(r.text).toContain("小甲蟲（KOCA 上架）");
    expect(r.text).toContain("已轉 950");
    expect(first(await send("U1", "飯鍋 護士兔兔沒貨")).text).toContain("沒買到");
    await expect(tx((t) => setLedgerRules(t, actor, { ...DEFAULT_RULES, koca: ["✅"] }))).rejects.toThrow("同時出現");
    await tx((t) => setLedgerRules(t, actor, null));
  });
});

describe("LINE 記帳機器人：一塊一塊的寫法", () => {
  it("代購／系列／品項 792/只 角色*1+角色*2", async () => {
    await bindAs("U1", jing);
    const store = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "本舖 鎌倉店" })).id;
      await createProduct(t, actor, { name: "鎌倉大佛 吉伊", categoryIds: [c] });
      await createProduct(t, actor, { name: "鎌倉大佛 兔兔", categoryIds: [c] });
      return c;
    });
    const text = "YUANS\n本舖 鎌倉店\n鎌倉大佛 792/只 吉伊*1+兔兔*1+栗子*2\n繡球花頭 726/只 吉伊*2+小八*1+兔兔*2\n已轉5000";
    const a = first(await send("U1", text));
    // 栗子、繡球花頭的都還沒有：一起問
    expect(a.text).toContain("還沒有：鎌倉大佛 栗子、繡球花頭 吉伊、繡球花頭 小八、繡球花頭 兔兔");
    const b = first(await tap("U1", "pick|all|new"));
    expect(b.text).toContain("記好了：本舖 鎌倉店");
    expect(b.text).toContain("鎌倉大佛 吉伊、鎌倉大佛 兔兔、鎌倉大佛 栗子（新）×2、繡球花頭 吉伊（新）×2");
    const v = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    expect(v.rows[0].agent).toBe("YUANS");
    expect([v.rows[0].total, v.rows[0].paid]).toEqual([792 * 4 + 726 * 5, 5000]);
  });
});

describe("LINE 記帳機器人：系列在上、代購在下", () => {
  it("本舖 鎌倉店／YUANS 順序反過來也可以；兩行都不認得就問", async () => {
    await bindAs("U1", jing);
    const store = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "本舖 鎌倉店" })).id;
      await createProduct(t, actor, { name: "鎌倉大佛 吉伊", categoryIds: [c] });
      return c;
    });
    const a = first(await send("U1", "本舖 鎌倉店\nYUANS\n鎌倉大佛 792/只 吉伊*1"));
    expect(a.text).toContain("記好了：本舖 鎌倉店");
    const v = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    expect(v.rows[0].agent).toBe("YUANS");
    // 都是新的：問哪一行是系列
    const b = first(await send("U1", "夏日祭\n小熊屋\n浴衣 650/只 吉伊*1"));
    expect(b.text).toContain("哪一個是系列");
    const c = first(await tap("U1", "head|0"));
    expect(c.text).toContain("沒有「夏日祭」");
    first(await tap("U1", "cat|new"));
    const d = first(await tap("U1", "ctype|0"));
    expect(d.text).toContain("還沒有：浴衣 吉伊");
    const e = first(await tap("U1", "pick|all|new"));
    expect(e.text).toContain("記好了：夏日祭");
    expect(e.text).toContain("小熊屋");
  });
});
