import { prisma, tx } from "@/server/db";
import { requireUser } from "@/server/auth";
import { viewOwner } from "@/server/view";
import { getDefaultRateMicro, getNavPins, getOrdersEnabled, getPlatformFees } from "@/server/services/settings";
import { NavPins } from "./nav-pins";
import { PlatformFees } from "./platform-fees";
import { DEFAULT_CHANNELS } from "@/lib/channels";
import { OrdersToggle } from "./orders-toggle";
import { businessDataCount } from "@/server/services/backup";
import { listOperators } from "@/server/services/operators";
import { getMe } from "@/server/me";
import { PageHeader, Section, LinkButton, Twd, Empty } from "@/components/ui";
import { RateForm, NameList, TypeList, OperatorList, HealthCheck, MeSelect, ExpenseForm, DeleteExpense, RestoreForm, LogoutAll } from "./parts";
import { costKind, fmtDate } from "@/lib/labels";
import { formatRate } from "@/lib/money";
import { ShippingMethods } from "./shipping";
import { ModePicker } from "@/components/mode";
import { listShippingMethods } from "@/server/services/shipping-methods";
import { listBindings, listLearned, listUnknown } from "@/server/services/linebot";
import { ClaudeKey, LineBotBind, LineBotLearned, LineBotUnknown } from "./line-bot";
import { LedgerRulesForm } from "./ledger-rules";
import { getLedgerRules } from "@/server/services/ledger";
import { DEFAULT_RULES } from "@/lib/ledger-parse";

export const metadata = { title: "匯出、備份與設定" };

const EXPORTS: [string, string, string][] = [
  ["products", "商品", "含庫存數量、別名與分類"],
  ["buyers", "買家", "不含收件人、電話、地址"],
  ["buyers?private=1", "買家（含收件資料）", "包含私人資料，請小心保管"],
  ["orders", "訂單明細", "每列一項商品，含付款與出貨狀態"],
  ["payments", "收款與退款", "所有付款與退款紀錄"],
  ["purchases", "採購品項", "各採購團的單價、幣別、匯率、數量與分攤費用"],
  ["inventory", "庫存流水", "每一次到貨、保留、出貨與調整"],
  ["shipments", "出貨紀錄", "不含收件資料"],
  ["to-ship", "待出貨清單", "依買家排序"],
  ["supplier-payments", "供應商付款", "每筆付給供應商的款項、實際付款人、幣別與狀態（含已作廢）"],
  ["receivings", "收貨清點", "每次收貨的確認人、實收、瑕疵與缺少數量"],
  ["sales", "現貨出售", "每筆出售的商品、數量、售價、成本與毛利（含已作廢）"],
];

export default async function Settings() {
  await requireUser();
  const [rate, chars, types, expenses, dataCount, audits, operators] = await Promise.all([
    getDefaultRateMicro(prisma),
    prisma.character.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    prisma.productType.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }], include: { catPrices: { select: { category: { select: { name: true } } } } } }),
    viewOwner().then((o) => prisma.expense.findMany({ where: o ? { OR: [{ ownerKey: o }, { ownerKey: null }] } : {}, orderBy: { date: "desc" }, take: 20 })),
    businessDataCount(),
    prisma.auditLog.findMany({ orderBy: { createdAt: "desc" }, take: 30 }),
    tx((t) => listOperators(t, { includeInactive: true })),
  ]);
  const shipping = await listShippingMethods(prisma, { includeInactive: true });
  const ordersOn = await getOrdersEnabled(prisma);
  const [fees, used] = await Promise.all([getPlatformFees(prisma), prisma.order.groupBy({ by: ["salesChannel"], where: { salesChannel: { not: null } }, _count: true, orderBy: { _count: { salesChannel: "desc" } }, take: 20 })]);
  const me = await getMe();
  const pins = await getNavPins(prisma, me);
  const meName = me ? (operators.find((o) => o.id === me)?.name ?? null) : null;
  const bindings = me ? (await tx((t) => listBindings(t, me))).filter((b) => !b.lineUserId.startsWith("claude-")) : [];
  const claudeKey = me ? await tx(async (t) => (await import("@/server/services/claude-api")).claudeTokenInfo(t, me)) : null;
  const unknown = await tx((t) => listUnknown(t));
  const learned = await tx((t) => listLearned(t));
  const ledgerRules = await tx((t) => getLedgerRules(t));
  const botOn = !!(process.env.LINE_BOT_CHANNEL_SECRET?.trim() && process.env.LINE_BOT_ACCESS_TOKEN?.trim());
  return (
    <div className="space-y-6">
      <PageHeader title="匯出、備份與設定" />
      {/* 分三區：常用的在最上面；匯出備份；不常動的名單與系統。一排跳轉，不用一路往下捲找 */}
      <nav aria-label="設定分區" className="-mt-2 flex flex-wrap gap-1.5">
        {[["#common", "常用設定"], ["#data", "匯出與備份"], ["#system", "名單與系統"]].map(([h, l]) => (
          <a key={h} href={h} className="flex min-h-9 items-center rounded-full border border-line bg-card px-3.5 text-[13.5px] text-ink-2 hover:bg-line-2">{l}</a>
        ))}
      </nav>

      <section aria-labelledby="set-common" id="common" className="scroll-mt-20 space-y-3">
        <h2 id="set-common" className="flex flex-wrap items-baseline gap-x-2 text-[17px] font-semibold">常用設定<span className="text-[13px] font-normal text-mute">接單開關、外觀、運費、抽成、匯率、誰在用、常用頁面</span></h2>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Section title="功能">
            <OrdersToggle on={ordersOn} />
          </Section>
          <Section title="外觀">
            <ModePicker />
          </Section>
          <Section title="常用運費方式">
            <ShippingMethods rows={shipping.map((x) => ({ id: x.id, name: x.name, kind: x.kind, currency: x.currency, amount: x.amount, active: x.active }))} />
          </Section>
          <Section title="販售平台抽成">
            <PlatformFees fees={fees} channels={[...new Set([...used.map((u) => u.salesChannel!).filter(Boolean), ...DEFAULT_CHANNELS])]} />
          </Section>
          <Section title="預設匯率（日幣才會用到）">
            <RateForm current={formatRate(rate)} />
          </Section>
          <Section title="經營者管理" actions={<LinkButton small href="/operators">經營者對帳</LinkButton>}>
            <OperatorList items={operators} />
            <MeSelect operators={operators.filter((o) => o.active).map((o) => ({ id: o.id, name: o.name }))} me={me} />
          </Section>
          <Section title="常用頁面">
            <NavPins pins={pins} ordersOn={ordersOn} meName={meName} />
          </Section>
          <Section title="LINE 記帳機器人">
            <LineBotBind meName={meName} bindings={bindings.map((b) => ({ lineUserId: b.lineUserId, name: b.name }))} configured={botOn} />
            <LineBotUnknown items={unknown} />
            <LineBotLearned items={learned} />
          </Section>
          <Section title="在 Claude 對話裡記帳">
            <ClaudeKey meName={meName} info={claudeKey} />
          </Section>
          <div id="ledger-rules" className="scroll-mt-20">
            <Section title="記帳寫法（採購帳、LINE 機器人）">
              <LedgerRulesForm rules={ledgerRules} defaults={DEFAULT_RULES} />
            </Section>
          </div>
        </div>
      </section>

      <section aria-labelledby="set-data" id="data" className="scroll-mt-20 space-y-3">
        <h2 id="set-data" className="flex flex-wrap items-baseline gap-x-2 text-[17px] font-semibold">匯出與備份<span className="text-[13px] font-normal text-mute">Excel／CSV、完整備份、還原</span></h2>
        <Section title="匯出資料" pad={false}>
          <ul className="divide-y divide-line-2">
            {EXPORTS.map(([k, label, desc]) => (
              <li key={k} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                <span><span className="font-medium">{label}</span><span className="ml-2 text-[13px] text-mute">{desc}</span></span>
                <span className="flex gap-2">
                  <LinkButton small href={`/api/export/${k}`}>Excel</LinkButton>
                  <LinkButton small href={`/api/export/${k}${k.includes("?") ? "&" : "?"}format=csv`}>CSV</LinkButton>
                </span>
              </li>
            ))}
          </ul>
          <p className="px-4 py-2 text-[12px] text-mute">CSV 已防範試算表公式注入：以 = + - @ 開頭的文字會加上單引號。</p>
        </Section>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Section title="完整備份">
            <p className="mb-3 text-sm text-ink-2">下載包含所有商品、買家、訂單、付款、退款、庫存、出貨、匯入與稽核紀錄的 JSON 檔，可在任何安裝本系統的環境還原。檔案含私人資料，請存放在安全的位置。</p>
            <LinkButton href="/api/backup" primary>下載完整備份</LinkButton>
            <p className="mt-2 text-[12px] text-mute">資料庫層級的備份（pg_dump）方式見 docs/備份與還原.md。</p>
          </Section>
          <Section title="從備份還原">
            <RestoreForm hasData={dataCount > 0} />
          </Section>
        </div>
      </section>

      <section aria-labelledby="set-system" id="system" className="scroll-mt-20 space-y-3">
        <h2 id="set-system" className="flex flex-wrap items-baseline gap-x-2 text-[17px] font-semibold">名單與系統<span className="text-[13px] font-normal text-mute">不常動：角色、共用品項、其他費用、帳號安全、健康檢查、操作紀錄</span></h2>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Section title="角色">
            <NameList kind="character" items={chars} />
          </Section>
          <Section title="共用品項">
            <p className="mb-2 text-[13px] text-mute">每個系列都能用的品項（吊娃、S 娃、徽章…）。點名字可以改名；停用後就不會出現在選單（以前的紀錄不動）。</p>
            <TypeList items={types.filter((t) => !t.seriesOnly).map((t) => ({ id: t.id, name: t.name, active: t.active }))} />
            {types.some((t) => t.seriesOnly) && (
              <p className="mt-3 text-[12.5px] text-mute" data-testid="series-only-types">
                只在某個系列的品項（到系列目錄改）：{types.filter((t) => t.seriesOnly).map((t) => `${t.name}${t.catPrices.length ? `（${t.catPrices.map((c) => c.category.name).join("、")}）` : ""}`).join("、")}
              </p>
            )}
          </Section>
        </div>
        <Section title="其他費用（不屬於任何採購團）">
          <ExpenseForm />
          {expenses.length === 0 ? <Empty>沒有其他費用。</Empty> : (
            <ul className="mt-3 divide-y divide-line-2 text-sm">
              {expenses.map((e) => (
                <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span>{e.date.toISOString().slice(0, 10)}｜{costKind[e.kind]}{e.note ? `｜${e.note}` : ""}</span>
                  <span className="flex items-center gap-2"><Twd v={e.amountTwd} /><DeleteExpense id={e.id} /></span>
                </li>
              ))}
            </ul>
          )}
        </Section>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Section title="帳號安全">
            <p className="mb-3 text-sm text-ink-2">管理者密碼設定在伺服器的環境變數 ADMIN_PASSWORD_HASH，修改方式見 README。登入 3 天未使用或 14 天後需要重新登入；同一來源連續輸錯 5 次會暫停 15 分鐘。</p>
            <LogoutAll />
          </Section>
          <Section title="資料健康檢查">
            <HealthCheck />
          </Section>
        </div>
        <Section title="最近的操作紀錄" pad={false}>
          <ul className="max-h-80 divide-y divide-line-2 overflow-y-auto text-[13px]">
            {audits.map((a) => (
              <li key={a.id} className="flex gap-3 px-4 py-1.5">
                <span className="num shrink-0 text-mute">{fmtDate(a.createdAt, true)}</span>
                <span className="font-mono text-[12px]">{a.action}</span>
                <span className="text-mute">{a.entity}</span>
              </li>
            ))}
          </ul>
        </Section>
      </section>
    </div>
  );
}
