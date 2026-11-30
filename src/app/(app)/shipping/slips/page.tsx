// 出貨明細表：放進包裹給客人核對的明細，一張 A4 印 8 張
import { prisma } from "@/server/db";
import { requireUser } from "@/server/auth";
import { PageHeader } from "@/components/ui";
import { taipeiParts, taipeiToUtc } from "@/lib/taipei";
import { maskName, type Slip } from "@/lib/slips";
import { SlipsView } from "./view";

export const metadata = { title: "出貨明細表" };

export default async function SlipsPage({ searchParams }: { searchParams: Promise<{ date?: string }> }) {
  await requireUser();
  const sp = await searchParams;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(sp.date ?? "") ? sp.date! : taipeiParts(new Date()).date;
  const from = taipeiToUtc(date, "00:00")!;
  const to = new Date(from.getTime() + 864e5);
  const ships = await prisma.shipment.findMany({
    where: { shippedAt: { gte: from, lt: to }, NOT: { method: "現貨出售" } },
    orderBy: { shippedAt: "asc" },
    include: { buyer: { select: { name: true, recipientName: true, shippingMethod: true, address: true } }, items: { include: { orderItem: { select: { productNameSnapshot: true, specNote: true, unitPrice: true, lineDiscount: true, qty: true } } } } },
  });
  const appSlips: Slip[] = ships
    .filter((s) => s.items.some((i) => i.qty > 0))
    .map((s) => {
      const [, m, d] = taipeiParts(s.shippedAt).date.split("-").map(Number);
      return {
        key: s.id,
        no: s.shipmentNo,
        date: `${m}/${d}`,
        buyer: s.buyer.name,
        recipient: maskName(s.buyer.recipientName),
        store: [s.method ?? s.buyer.shippingMethod, s.buyer.address].filter(Boolean).join(" "),
        items: s.items.filter((i) => i.qty > 0).map((i) => ({ name: i.orderItem.productNameSnapshot + (i.orderItem.specNote ? `（${i.orderItem.specNote}）` : ""), qty: i.qty })),
        total: s.items.reduce((a, i) => a + i.qty * i.orderItem.unitPrice - Math.round((i.orderItem.lineDiscount * i.qty) / Math.max(1, i.orderItem.qty)), 0),
      };
    });
  return (
    <div className="space-y-4">
      <PageHeader title="出貨明細表" sub="放進包裹給客人核對，一張 A4 印 8 張；可以列印或存成圖片" back={{ href: "/shipping", label: "出貨" }} />
      <SlipsView appSlips={appSlips} date={date} />
    </div>
  );
}
