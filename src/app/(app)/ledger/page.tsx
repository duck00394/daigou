// 採購帳：一個系列一頁，像記事本一樣一行一個代購（跟誰買、買了哪些、已轉多少）
import Link from "next/link";
import { prisma, tx } from "@/server/db";
import { requireUser } from "@/server/auth";
import { getView } from "@/server/view";
import { PageHeader } from "@/components/ui";
import { ledgerView, getLedgerRules } from "@/server/services/ledger";
import { LedgerClient } from "./view";
import { AreaTabs } from "@/components/area-tabs";

export const metadata = { title: "採購帳" };

export default async function LedgerPage({ searchParams }: { searchParams: Promise<{ cat?: string }> }) {
  await requireUser();
  const sp = await searchParams;
  const view = await getView();
  // 只看自己的：「全部」時用這支手機設定的「我」
  const owner = view.key === "all" ? view.me : view.key;
  const ownerName = view.ops.find((o) => o.id === owner)?.name ?? null;
  const cats = await prisma.category.findMany({ where: { active: true }, orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }], select: { id: true, name: true } });
  const cat = cats.find((c) => c.id === sp.cat) ?? null;
  const rules = await tx((t) => getLedgerRules(t));
  const data = cat && owner ? await tx((t) => ledgerView(t, { categoryId: cat.id, owner })) : null;
  const products = cat
    ? await prisma.product.findMany({ where: { archivedAt: null, categories: { some: { categoryId: cat.id } } }, orderBy: { name: "asc" }, select: { id: true, name: true, estCostTwd: true, salePriceTwd: true } })
    : [];
  return (
    <div className="space-y-4">
      <AreaTabs area="money" current="/ledger" />
      <PageHeader title={cat ? `${cat.name}　採購帳` : "採購帳"} sub={`一行打一個代購：代購名、角色…、${rules.paid[0]}金額；${rules.koca[0]}＝KOCA 上架、${rules.myship[0]}＝賣貨便上架、${rules.sold[0]}＝已賣掉`} />
      <form className="flex flex-wrap items-center gap-2 text-[14px]">
        <label className="flex items-center gap-2">
          <span className="shrink-0">系列</span>
          <select name="cat" defaultValue={cat?.id ?? ""} className="min-h-11 rounded-lg border border-field bg-card px-3 text-[15px]">
            <option value="">選系列</option>
            {cats.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </label>
        <button type="submit" className="min-h-11 rounded-lg border border-line bg-card px-4">開啟</button>
        {ownerName && <span className="text-[13px] text-mute">記成 {ownerName} 的貨</span>}
        <Link href="/settings#ledger-rules" className="text-[13px] text-ai">改寫法</Link>
      </form>
      {!owner && (
        <p className="rounded-xl border border-line bg-card p-4 text-[14px]">
          請先在右上角「現在看誰的」選你自己（JING 或宸），採購帳只記、只看自己的。<Link href="/settings" className="ml-1 text-ai">設定</Link>
        </p>
      )}
      {cat && owner && data && <LedgerClient categoryId={cat.id} owner={owner} data={data} products={products} />}
      {!cat && <p className="text-[14px] text-mute">先選一個系列。</p>}
    </div>
  );
}
