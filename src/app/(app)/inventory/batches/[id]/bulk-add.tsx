"use client";
import { Icon } from "@/components/icons";
import { SeriesPicker, type SeriesOpt } from "@/components/series-picker";
import type { RowDefault } from "@/server/services/series";
// 批次新增系列商品：同一張表格填寫多個角色的單價與數量，一次建立。
// 桌面：可鍵盤移動、貼上多格（從 Excel 複製）；手機：每列顯示為一張卡片。
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Button, Modal, inputCls, notify, useIdemKey, useLeaveGuard, useToast } from "@/components/client";
import {
  addCategoryCharacterAction,
  bulkAddAction,
  lastUsedRosterAction,
  rowDefaultsAction,
  saveProductTypeQuickAction,
  saveSeriesAction,
  saveTemplateAction,
  seriesRosterAction,
  itemCharactersAction,
  hideSharedAction,
} from "@/actions/series";
import { formatJpy, formatTwd, jpyToTwd } from "@/lib/money";
import { toDateTimeInput } from "@/lib/labels";
import { addSupplierPaymentAction } from "@/actions/operators";
import { TypeSetLine } from "./type-set";

type Currency = "JPY" | "TWD";
type Opt = { id: string; name: string };
type Template = { id: string; name: string; productTypeId: string | null; items: { characterId: string; spec: string | null }[] };
type RowState = {
  key: string;
  characterId: string; // "" = 未選；"__new__" = 輸入新角色
  newName: string;
  spec: string;
  unitCost: string;
  currency: Currency;
  qty: string;
  salePrice: string;
  hint: string; // 參考價來源
  serverError?: string;
  curSet?: boolean; // 自己改過幣別：「都是 N 元」不改這列的幣別
  touched?: boolean; // 使用者已經點進價格欄位：背景帶入的參考價不再覆蓋或接在後面
  loading?: boolean; // 正在讀取參考價：價格欄暫停輸入，避免讀到的數字和正在打的字混在一起
  more?: boolean; // 手機：展開規格、幣別、想賣價
  ownerId?: string; // 合資團：這件是誰的（沒設＝跟著「全部設成」）
  typeId?: string; // 這列是哪個品項（同一團一次買吊娃＋S 娃）；沒設＝跟著上面選的品項
};
type Result = { rowKey: string; ok: boolean; already?: boolean; error?: string; productName?: string };

const COLS = ["character", "spec", "unitCost", "currency", "qty", "salePrice"] as const;
type Col = (typeof COLS)[number];

let seq = 0;
const newKey = () => `r${Date.now().toString(36)}${(seq++).toString(36)}`;
/** 同一個品項的列排在一起（照品項第一次出現的順序），畫面分組才不會斷成兩段 */
function regroup(rs: RowState[]) {
  const first = new Map<string, number>();
  rs.forEach((r, i) => {
    const k = r.typeId ?? "\u0000";
    if (!first.has(k)) first.set(k, i);
  });
  return rs.map((r, i) => ({ r, i })).sort((a, b) => first.get(a.r.typeId ?? "\u0000")! - first.get(b.r.typeId ?? "\u0000")! || a.i - b.i).map((x) => x.r);
}
const fmtAgo = (at: number) => {
  const m = Math.max(0, Math.round((Date.now() - at) / 60000));
  return m < 1 ? "剛剛" : m < 60 ? `${m} 分鐘前` : m < 1440 ? `${Math.round(m / 60)} 小時前` : `${Math.round(m / 1440)} 天前`;
};
const blankRow = (currency: Currency): RowState => ({ key: newKey(), characterId: "", newName: "", spec: "", unitCost: "", currency, qty: "", salePrice: "", hint: "" });

const toInt = (s: string): number | null => {
  const t = s.replace(/[,，\s]/g, "").replace(/^(NT\$|\$|¥|￥)/i, "");
  if (t === "") return null;
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
};

function isBlank(r: RowState) {
  return !r.characterId && !r.newName.trim() && !r.unitCost.trim() && !r.qty.trim() && !r.spec.trim();
}

function rowError(r: RowState): string | null {
  if (isBlank(r)) return null;
  if (!r.characterId || (r.characterId === "__new__" && !r.newName.trim())) return "請選擇或輸入角色／款式";
  const c = toInt(r.unitCost);
  if (c === null) return "請填寫單價";
  if (!Number.isInteger(c) || c < 0) return "單價必須是不小於 0 的整數";
  const q = toInt(r.qty);
  if (q === null) return "請填寫數量";
  if (!Number.isInteger(q) || q <= 0) return "數量必須是正整數";
  const sp = toInt(r.salePrice);
  if (sp !== null && (!Number.isInteger(sp) || sp < 0)) return "對客售價必須是不小於 0 的整數";
  return null;
}

export function BulkAddGrid({
  batchId,
  supplierId,
  supplierCurrency: supplierCurrencyProp,
  rateMicro,
  series: seriesInit,
  types: typesInit,
  ensureBatch,
  onSaved,
  onClosed,
  category = null,
  seriesOptions,
  initialSeriesId = null,
  initialTypeId = null,
  joint = null,
  pay = null,
}: {
  /** 儲存列旁邊填「已付」：存好後一起記成這團的付款（payer＝誰付的；extraTwd＝運費等，算總額用） */
  pay?: { payer: string | null; extraTwd: number } | null;
  /** 合資團：每一列可以選「誰的」；pct＝一起的怎麼分（用來算各人小計） */
  joint?: { ops: Opt[]; pct: Record<string, number> } | null;
  /** 預設帶上次用的 IP／系列、種類 */
  initialSeriesId?: string | null;
  initialTypeId?: string | null;
  /** 這團的活動：商品名稱＝活動＋角色＋種類，不同活動是不同商品 */
  category?: { id: string; name: string } | null;
  /** 給了就可以換這批商品的系列（一團可以放好幾個系列） */
  seriesOptions?: SeriesOpt[];
  batchId: string | null; // 還沒建立採購團時為 null，送出時由 ensureBatch 建立
  ensureBatch?: () => Promise<string | null>;
  onSaved?: (batchId: string, created: number) => void;
  /** 看完「批次新增結果」按知道了；allOk = 這次全部成功 */
  onClosed?: (allOk: boolean) => void;
  supplierId: string | null;
  supplierCurrency: Currency;
  rateMicro: number;
  series: Opt[];
  /** only：只屬於這些系列的品項（例：A賞）；沒有＝共用 */
  types: (Opt & { only?: string[] | null })[];
}) {
  // 這批商品的系列：預設跟著這團（或上面選的系列），可以換
  const [cat, setCat] = useState(category);
  const [changingCat, setChangingCat] = useState(false);
  useEffect(() => setCat(category), [category?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [seriesList, setSeriesList] = useState(seriesInit);
  const [types, setTypes] = useState(typesInit);
  const [seriesId, setSeriesId] = useState((initialSeriesId && seriesInit.some((x) => x.id === initialSeriesId) ? initialSeriesId : null) ?? seriesInit[0]?.id ?? "");
  const [typeId, setTypeId] = useState(initialTypeId && typesInit.some((x) => x.id === initialTypeId) ? initialTypeId : "");
  const [roster, setRoster] = useState<Opt[]>([]);
  const [ownerAll, setOwnerAll] = useState(""); // 合資：全部設成（"" ＝ 一起的）
  const ownerOf = (r: RowState) => r.ownerId ?? ownerAll;
  const [templates, setTemplates] = useState<Template[]>([]);
  // 這批商品的幣別：預設跟代購設定的一樣，可以在上面一次改整批（每一列細項還能單獨改）
  const [supplierCurrency, setSupplierCurrency] = useState<Currency>(supplierCurrencyProp);
  useEffect(() => setSupplierCurrency(supplierCurrencyProp), [supplierCurrencyProp]);
  const [rows, setRows] = useState<RowState[]>([blankRow(supplierCurrencyProp)]);
  const [sameBy, setSameBy] = useState<Record<string, string>>({});
  const [sameQty, setSameQty] = useState("");
  const [payOpen, setPayOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[] | null>(null);
  const closeResults = () => {
    const allOk = !!results && results.every((x) => x.ok);
    setResults(null);
    onClosed?.(allOk);
  };
  const [showErrors, setShowErrors] = useState(false);
  const [tplName, setTplName] = useState("");
  const [newSeries, setNewSeries] = useState<string | null>(null);
  const [showIp, setShowIp] = useState(false);
  const [newType, setNewType] = useState<string | null>(null);
  const idem = useIdemKey();
  // 已付（台幣）：存好後一起記成這團的付款
  const [paid, setPaid] = useState("");
  const paidAmount = () => Number(paid.replace(/[^\d]/g, "")) || 0;
  const nowLocal = () => toDateTimeInput(new Date());
  // 還有沒存的採購列：離開前先問
  useLeaveGuard(rows.some((r) => !isBlank(r)) && !busy);
  const toast = useToast();
  const router = useRouter();
  const grid = useRef<HTMLDivElement>(null);

  // 草稿：只存在這台裝置（瀏覽器），不會進帳、不影響庫存和成本。
  // 同一團（或「新增採購」）才會問要不要帶回來；帶回來時連「這批商品的系列」、IP、品項一起還原，畫面上寫清楚是哪個系列哪個品項。
  // 按「帶回來」才會套用；存好或清空就刪掉，3 天沒用自動丟掉
  // sent：按過儲存但沒收到結果（網路斷了）→ 可能其實已經存好，帶回來前要先提醒去看那一團
  type Draft = { at: number; rows: RowState[]; cat: { id: string; name: string } | null; seriesId: string; typeId: string; typeName: string; sent?: { at: number; batchId: string } };
  const sentRef = useRef<Draft["sent"]>(undefined);
  const draftKey = `daigou:bulk-draft:${batchId ?? "new"}`;
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftReady = useRef<string | null>(null);
  useEffect(() => {
    draftReady.current = null;
    setDraft(null);
    try {
      const raw = localStorage.getItem(draftKey);
      const d = raw ? (JSON.parse(raw) as Draft) : null;
      if (d && Array.isArray(d.rows) && d.rows.length && Date.now() - d.at < 3 * 86400_000) setDraft(d);
      else if (raw) localStorage.removeItem(draftKey);
    } catch {}
    draftReady.current = draftKey;
  }, [draftKey]);
  useEffect(() => {
    if (draftReady.current !== draftKey || draft) return; // 還沒決定要不要帶回舊草稿前，不覆蓋它
    // 「都是 N 元」帶入的單價也存進草稿，帶回來時直接是那個價
    const keep = rows.filter((r) => !isBlank(r)).map((r) => (sameOn(r) ? { ...r, unitCost: sameOf(r)!, currency: r.curSet ? r.currency : supplierCurrency } : r)).map(({ key, characterId, newName, spec, unitCost, currency, qty, salePrice, ownerId, typeId: t }) => ({ key, characterId, newName, spec, unitCost, currency, qty, salePrice, ownerId, typeId: t ?? typeId, hint: "" }));
    const typeName = types.find((x) => x.id === typeId)?.name ?? "";
    const t = setTimeout(() => {
      try {
        if (keep.length) localStorage.setItem(draftKey, JSON.stringify({ at: Date.now(), rows: keep, cat: cat ?? null, seriesId, typeId, typeName, sent: sentRef.current } satisfies Draft));
        else localStorage.removeItem(draftKey);
      } catch {}
    }, 400);
    return () => clearTimeout(t);
  }, [rows, draftKey, draft, cat, seriesId, typeId, types, sameBy]); // eslint-disable-line react-hooks/exhaustive-deps
  const restoreDraft = () => {
    if (!draft) return;
    setCat(draft.cat);
    if (seriesList.some((x) => x.id === draft.seriesId)) setSeriesId(draft.seriesId);
    setTypeId(types.some((x) => x.id === draft.typeId) ? draft.typeId : "");
    setRows(draft.rows.map((r) => ({ ...r, key: newKey(), touched: true })));
    setDraft(null);
  };
  // 這個系列設成「採購時不列共用品項」（例：一番賞只有 A賞、B賞…）
  const [hideShared, setHideShared] = useState<{ cat: string; hide: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    if (!cat?.id) return setHideShared(null);
    const id = cat.id;
    hideSharedAction(id).then((r) => live && setHideShared({ cat: id, hide: r.ok ? r.data : false }));
    return () => {
      live = false;
    };
  }, [cat?.id]);
  const hide = !!cat && hideShared?.cat === cat.id && hideShared.hide;
  const typesHere = types.filter((x) => !!x.only && !!cat && x.only.includes(cat.id));
  const typesShared = hide ? [] : types.filter((x) => !x.only);
  // 換了系列：原本選的是別的系列專屬的品項（例：A賞），或這個系列不列的共用品項，就清掉
  useEffect(() => {
    if (typeId && !typesHere.some((x) => x.id === typeId) && !typesShared.some((x) => x.id === typeId)) setTypeId("");
  }, [cat?.id, hide]); // eslint-disable-line react-hooks/exhaustive-deps
  // 系列目錄裡這個品項設的角色（例：D賞 → 咻咻、拉麵）：有設就只列這些，其他角色收起來
  const [itemChars, setItemChars] = useState<Opt[] | null>(null);
  const [seriesChars, setSeriesChars] = useState<Opt[]>([]);
  const [showOthers, setShowOthers] = useState(false);
  const [itemRev, setItemRev] = useState(0);
  useEffect(() => {
    let live = true;
    setShowOthers(false);
    if (!cat?.id || !typeId) {
      setItemChars(null);
      setSeriesChars([]);
      return;
    }
    itemCharactersAction(cat.id, typeId).then((r) => {
      if (!live) return;
      setItemChars(r.ok ? r.data.item : null);
      setSeriesChars(r.ok ? r.data.series : []);
    });
    return () => {
      live = false;
    };
  }, [cat?.id, typeId, itemRev]);
  // 角色清單（IP＋這個系列加的）再加上系列目錄這個品項有的（萬一有不在清單裡的）
  const rosterAll = useMemo(() => [...roster, ...[...(itemChars ?? []), ...seriesChars].filter((c, i, l) => !roster.some((x) => x.id === c.id) && l.findIndex((y) => y.id === c.id) === i)], [roster, itemChars, seriesChars]);
  const dropDraft = () => {
    try {
      localStorage.removeItem(draftKey);
    } catch {}
    setDraft(null);
  };

  const catId = cat?.id ?? null;
  const loadRoster = useCallback(async (sid: string) => {
    if (!sid) {
      setRoster([]);
      setTemplates([]);
      return;
    }
    const r = await seriesRosterAction(sid, catId);
    if (r.ok) {
      setRoster(r.data.characters);
      setTemplates(r.data.templates);
    }
  }, [catId]);
  useEffect(() => {
    loadRoster(seriesId);
  }, [seriesId, loadRoster]);

  const nameOf = (cid: string) => rosterAll.find((c) => c.id === cid)?.name ?? "";

  /**
   * 依角色清單新增列，並帶入參考價格（逐角色不同，可再修改）。
   * 先立即加入列（不等伺服器），參考價回來後只補在使用者還沒自己填的欄位；
   * 若已有「填了價格但還沒選角色」的列，優先把角色填進那一列，不會多出一列。
   */
  async function addCharacters(items: { characterId: string; spec?: string | null }[], opts: { replace?: boolean; productTypeId?: string | null } = {}) {
    if (!seriesId) return notify("請先選擇系列");
    const replace = !!opts.replace;
    const tid = opts.productTypeId !== undefined ? opts.productTypeId : typeId || null;
    const specs: Record<string, string | null> = {};
    items.forEach((i) => (specs[i.characterId] = i.spec ?? null));
    // 選了角色，數量先帶 1（買多件再改）
    const tkey = tid ?? "";
    const pending = items.map((i) => ({ ...blankRow(supplierCurrency), characterId: i.characterId, spec: i.spec ?? "", qty: Number(sameQty) > 0 ? sameQty : "1", hint: "讀取參考價…", loading: true, typeId: tkey }));
    const placed = new Map<string, string>(); // characterId|spec → row key
    setRows((rs) => {
      const kept = replace ? [] : rs.filter((r) => !isBlank(r));
      const tOf = (r: RowState) => r.typeId ?? tkey;
      // 同一個品項裡同一角色不重複；不同品項（吊娃、S 娃）可以各有一列
      const existing = new Set(kept.map((r) => `${tOf(r)}|${r.characterId}|${r.spec.trim()}`));
      const out = [...kept];
      for (const n of pending) {
        const k = `${tkey}|${n.characterId}|${n.spec.trim()}`;
        if (existing.has(k)) continue;
        existing.add(k);
        const orphan = out.findIndex((r) => !r.characterId && !r.newName.trim());
        if (orphan >= 0) {
          out[orphan] = { ...out[orphan], typeId: tkey, characterId: n.characterId, spec: out[orphan].spec || n.spec, qty: out[orphan].qty || "1", hint: n.hint, loading: !out[orphan].unitCost };
          placed.set(k, out[orphan].key);
        } else {
          // 加在同一個品項那一組的最後面（畫面照品項分組）
          let at = -1;
          out.forEach((r, i) => {
            if (tOf(r) === tkey) at = i;
          });
          if (at >= 0) out.splice(at + 1, 0, n);
          else out.push(n);
          placed.set(k, n.key);
        }
      }
      return out.length ? out : [blankRow(supplierCurrency)];
    });
    let defaults: RowDefault[] = [];
    try {
      const d = await rowDefaultsAction({ seriesId, productTypeId: tid, supplierId, categoryId: cat?.id ?? null, characterIds: items.map((i) => i.characterId), specs });
      if (d.ok) defaults = d.data;
    } catch {
      /* 讀不到參考價也要讓使用者可以輸入 */
    }
    setRows((rs) =>
      rs.map((r) => {
        const isOurs = [...placed.values()].includes(r.key);
        if (!isOurs) return r;
        const df = defaults.find((x) => x.characterId === r.characterId && (x.spec ?? null) === (r.spec.trim() || null)) ?? defaults.find((x) => x.characterId === r.characterId);
        if (!df || r.touched) return { ...r, loading: false, hint: r.hint === "讀取參考價…" ? "" : r.hint };
        return {
          ...r,
          // 使用者已經自己輸入的不覆蓋
          unitCost: r.unitCost || (df.unitCost != null ? String(df.unitCost) : ""),
          currency: r.unitCost ? r.currency : ((df.currency as Currency | undefined) ?? r.currency),
          salePrice: r.salePrice || (df.salePriceTwd != null ? String(df.salePriceTwd) : ""),
          hint: df.unitCost != null ? `參考：${df.source}` : "",
          loading: false,
        };
      }),
    );
  }

  const inCurrentType = (r: RowState) => (r.typeId ?? typeId) === typeId;
  function toggleCharacter(cid: string) {
    const mine = (r: RowState) => r.characterId === cid && !r.spec.trim() && inCurrentType(r);
    const has = rows.some(mine);
    if (has) setRows((rs) => (rs.length > 1 ? rs.filter((r) => !mine(r)) : [blankRow(supplierCurrency)]));
    else addCharacters([{ characterId: cid }]);
  }

  // 「＋ 新角色」：有系列就只加在這個系列（IP 預設名單不變），加好直接加一列
  const [newChip, setNewChip] = useState<string | null>(null);
  async function addNewChip() {
    const name = (newChip ?? "").trim();
    if (!name) return notify("請輸入角色名字");
    const has = rosterAll.find((c) => c.name === name);
    if (has) {
      setNewChip(null);
      if (!rows.some((r) => r.characterId === has.id && !r.spec.trim() && inCurrentType(r))) addCharacters([{ characterId: has.id }]);
      return;
    }
    if (!cat) {
      setRows((rs) => [...rs.filter((r) => !isBlank(r)), { ...blankRow(supplierCurrency), characterId: "__new__", newName: name, qty: Number(sameQty) > 0 ? sameQty : "1", typeId }]);
      setNewChip(null);
      return;
    }
    const r = await addCategoryCharacterAction(name, [cat.id]);
    if (!r.ok) return notify(r.error);
    setRoster((l) => (l.some((c) => c.id === r.data.id) ? l : [...l, { id: r.data.id, name: r.data.name }]));
    // 這個品項有設角色的話，新角色也列在上面（存好後就會記到這個品項底下）
    setItemChars((l) => (l && l.length && !l.some((c) => c.id === r.data.id) ? [...l, { id: r.data.id, name: r.data.name }] : l));
    setNewChip(null);
    addCharacters([{ characterId: r.data.id }]);
  }

  // 改了某列：這列就固定在現在選的品項（之後換品項也不會跑掉）
  const update = (key: string, patch: Partial<RowState>) =>
    setRows((rs) => {
      const pinning = rs.some((r) => r.key === key && r.typeId === undefined);
      const next = rs.map((r) => (r.key === key ? { ...r, typeId: r.typeId ?? typeId, ...patch, serverError: undefined } : r));
      return pinning ? regroup(next) : next;
    });
  const addRow = () => setRows((rs) => [...rs, blankRow(rs[rs.length - 1]?.currency ?? supplierCurrency)]);
  const removeRow = (key: string) => setRows((rs) => (rs.length > 1 ? rs.filter((r) => r.key !== key) : [blankRow(supplierCurrency)]));
  const duplicateRow = (key: string) =>
    setRows((rs) => {
      const i = rs.findIndex((r) => r.key === key);
      const src = rs[i];
      const copy: RowState = { ...src, key: newKey(), characterId: "", newName: "", spec: "", hint: "", serverError: undefined };
      return [...rs.slice(0, i + 1), copy, ...rs.slice(i + 1)];
    });

  // ── 鍵盤移動 ──
  function focusCell(row: number, col: number) {
    const el = grid.current?.querySelector<HTMLElement>(`[data-row="${row}"][data-col="${col}"]`);
    el?.focus();
    if (el instanceof HTMLInputElement) el.select();
  }
  function onKeyDown(e: React.KeyboardEvent, row: number, col: number) {
    if (e.key === "Enter" || (e.key === "ArrowDown" && !(e.target instanceof HTMLSelectElement))) {
      e.preventDefault();
      if (row === rows.length - 1) {
        addRow();
        setTimeout(() => focusCell(row + 1, col), 0);
      } else focusCell(row + 1, col);
    } else if (e.key === "ArrowUp" && !(e.target instanceof HTMLSelectElement)) {
      e.preventDefault();
      focusCell(Math.max(0, row - 1), col);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
      e.preventDefault();
      duplicateRow(rows[row].key);
    }
  }

  // ── 貼上多格（從 Excel／試算表複製，Tab 分欄、換行分列） ──
  function onPaste(e: React.ClipboardEvent, row: number, col: number) {
    const text = e.clipboardData.getData("text/plain");
    if (!/[\t\n]/.test(text.replace(/\n$/, ""))) return; // 單格交給瀏覽器
    e.preventDefault();
    const lines = text.replace(/\r/g, "").replace(/\n$/, "").split("\n").map((l) => l.split("\t"));
    setRows((rs) => {
      const out = [...rs];
      lines.forEach((cells, li) => {
        const ri = row + li;
        if (!out[ri]) out[ri] = blankRow(out[out.length - 1]?.currency ?? supplierCurrency);
        let r = { ...out[ri], serverError: undefined };
        cells.forEach((raw, ci) => {
          const c = COLS[col + ci] as Col | undefined;
          const v = raw.trim();
          if (!c) return;
          if (c === "character") {
            const hit = rosterAll.find((x) => x.name === v);
            r = hit ? { ...r, characterId: hit.id, newName: "" } : v ? { ...r, characterId: "__new__", newName: v } : r;
          } else if (c === "currency") {
            const u = v.toUpperCase();
            if (u === "JPY" || u === "TWD" || v === "日幣" || v === "台幣") r = { ...r, currency: u === "TWD" || v === "台幣" ? "TWD" : "JPY" };
          } else r = { ...r, [c]: v };
        });
        out[ri] = r;
      });
      return out;
    });
    toast(`已貼上 ${lines.length} 列`, "info");
  }

  // ── 統計 ──
  // 「吊娃都是 N 元」：每個品項各一個價；這個品項單價沒自己打的列都用它（含之後加的列、背景帶入的參考價）
  const sameOf = (r: RowState) => {
    const v = sameBy[r.typeId ?? typeId]?.trim() ?? "";
    return v && Number.isInteger(toInt(v)) && toInt(v)! > 0 ? v : null;
  };
  const sameOn = (r: RowState) => !isBlank(r) && !(r.touched && r.unitCost.trim() !== "") && sameOf(r) !== null;
  // 不知道單價：填這批商品總共多少，空白單價的列平均分（之後知道實際單價再到「編輯」改）
  const [lump, setLump] = useState("");
  const fill = useMemo(() => {
    const out = new Map<string, string>();
    const L = toInt(lump);
    if (L === null || !Number.isInteger(L) || L < 0) return out;
    // 空白或自動帶入（沒自己改過）的單價都算「不知道」
    const unknown = (r: RowState) => toInt(r.unitCost) === null || !r.touched;
    const blanks = rows.filter((r) => !isBlank(r) && !sameOn(r) && unknown(r) && Number.isInteger(toInt(r.qty)) && (toInt(r.qty) ?? 0) > 0);
    if (!blanks.length) return out;
    const known = rows.filter((r) => !isBlank(r) && (sameOn(r) || !unknown(r)) && Number.isInteger(toInt(sameOn(r) ? sameOf(r)! : r.unitCost)) && Number.isInteger(toInt(r.qty))).reduce((sum, r) => sum + toInt(r.qty)! * toInt(sameOn(r) ? sameOf(r)! : r.unitCost)!, 0);
    const pieces = blanks.reduce((sum, r) => sum + toInt(r.qty)!, 0);
    const per = Math.round(Math.max(0, L - known) / pieces);
    for (const r of blanks) out.set(r.key, String(per));
    return out;
  }, [lump, rows, sameBy]); // eslint-disable-line react-hooks/exhaustive-deps
  const eff = useMemo(
    () => rows.map((r) => (sameOn(r) ? { ...r, unitCost: sameOf(r)!, currency: r.curSet ? r.currency : supplierCurrency } : fill.has(r.key) ? { ...r, unitCost: fill.get(r.key)! } : r)),
    [rows, fill, sameBy, typeId, supplierCurrency], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // 合資：這批各人小計（台幣，一起的照比例）
  const jointSum = useMemo(() => {
    if (!joint) return "";
    const by = new Map<string, number>(joint.ops.map((o) => [o.id, 0]));
    let shared = 0;
    for (const r of eff) {
      const q = toInt(r.qty);
      const c = toInt(r.unitCost);
      if (isBlank(r) || q === null || c === null || !Number.isFinite(q * c)) continue;
      const v = r.currency === "JPY" ? Math.round((q * c * rateMicro) / 1_000_000) : q * c;
      const o = ownerOf(r);
      if (o && by.has(o)) by.set(o, by.get(o)! + v);
      else shared += v;
    }
    const tot = Object.values(joint.pct).reduce((a, b) => a + b, 0) || 1;
    return joint.ops.map((o) => `${o.name} ${formatTwd(Math.round(by.get(o.id)! + (shared * (joint.pct[o.id] ?? 0)) / tot))}`).join("、") + (shared ? `（含一起的 ${formatTwd(shared)}）` : "");
  }, [eff, joint, ownerAll, rateMicro]); // eslint-disable-line react-hooks/exhaustive-deps

  // 表格裡有幾個品項：兩個以上才分組顯示
  const groupInfo = useMemo(() => {
    const m = new Map<string, { name: string; rows: number; qty: number }>();
    for (const r of rows) {
      if (isBlank(r)) continue;
      const tid = r.typeId ?? typeId;
      const g = m.get(tid) ?? { name: types.find((x) => x.id === tid)?.name ?? "", rows: 0, qty: 0 };
      g.rows++;
      g.qty += Number(toInt(r.qty)) || 0;
      m.set(tid, g);
    }
    return m;
  }, [rows, typeId, types]);
  const multiType = groupInfo.size > 1;
  const stats = useMemo(() => {
    let valid = 0;
    let qty = 0;
    let jpy = 0;
    let twd = 0;
    let invalid = 0;
    for (const r of eff) {
      if (isBlank(r)) continue;
      if (rowError(r)) {
        invalid++;
        continue;
      }
      valid++;
      const q = toInt(r.qty)!;
      const c = toInt(r.unitCost)!;
      qty += q;
      if (r.currency === "JPY") jpy += q * c;
      else twd += q * c;
    }
    return { valid, invalid, qty, jpy, twd, approxTwd: twd + jpyToTwd(jpy, rateMicro) };
  }, [eff, rateMicro]);
  const grandTwd = Math.round(stats.approxTwd + (pay?.extraTwd ?? 0));
  const overpaid = !!pay && paidAmount() > grandTwd && grandTwd > 0;

  // 同次送出中的重複角色與規格
  const dupKeys = useMemo(() => {
    const seen = new Map<string, number>();
    const dup = new Set<string>();
    rows.forEach((r) => {
      if (isBlank(r)) return;
      const name = r.characterId === "__new__" ? r.newName.trim() : nameOf(r.characterId);
      if (!name) return;
      const k = `${r.typeId ?? typeId}|${name}|${r.spec.trim()}`;
      if (seen.has(k)) dup.add(r.key);
      else seen.set(k, 1);
    });
    return dup;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, rosterAll, typeId]);

  async function submit() {
    setBusy(true);
    try {
      const payloadRows = eff.filter((r) => !isBlank(r));
      const payload = payloadRows
        .map((r) => ({
          tid: r.typeId ?? typeId,
          rowKey: r.key,
          characterId: r.characterId && r.characterId !== "__new__" ? r.characterId : null,
          newCharacterName: r.characterId === "__new__" ? r.newName.trim() : null,
          spec: r.spec.trim() || null,
          unitCost: toInt(r.unitCost),
          currency: r.currency,
          qty: toInt(r.qty),
          salePriceTwd: toInt(r.salePrice),
          ...(joint ? { ownerId: ownerOf(r) || null } : {}),
        }));
      const targetId = batchId ?? (ensureBatch ? await ensureBatch() : null);
      // 先在草稿記一筆「送出了」：萬一收不到結果、之後重新整理，帶回草稿前會提醒先去看這一團
      if (targetId) {
        sentRef.current = { at: Date.now(), batchId: targetId };
        try {
          const raw = localStorage.getItem(draftKey);
          if (raw) localStorage.setItem(draftKey, JSON.stringify({ ...(JSON.parse(raw) as Draft), sent: sentRef.current }));
        } catch {}
      }
      if (!targetId) return;
      // 照品項分開送（吊娃一次、S 娃一次）；每個品項有自己的重送鍵，重按不會重複
      const tids = [...new Set(payload.map((x) => x.tid))];
      const d = { created: 0, already: 0, failed: 0, results: [] as Result[] };
      for (const tid of tids) {
        const part = payload.filter((x) => x.tid === tid).map(({ tid: _t, ...x }) => x); // eslint-disable-line @typescript-eslint/no-unused-vars
        const res = await bulkAddAction({ batchId: targetId, seriesId, productTypeId: tid || null, submissionKey: `${idem.key}:${tid || "none"}`, rows: part, categoryId: cat?.id ?? null });
        if (!res.ok) {
          notify(res.error);
          if (!d.results.length) return;
          d.failed += part.length;
          d.results.push(...part.map((x) => ({ rowKey: x.rowKey, ok: false, error: res.error })));
          continue;
        }
        d.created += res.data.created;
        d.already += res.data.already;
        d.failed += res.data.failed;
        d.results.push(...res.data.results);
      }
      // 已付：全部存好才記成這團的付款（同一次送出只記一筆）
      const paidNum = paidAmount();
      if (pay && paidNum > 0 && d.failed === 0) {
        const pr = await addSupplierPaymentAction(targetId, { paidById: pay.payer, paidAt: nowLocal(), amount: paidNum, currency: "TWD", status: "PAID", purpose: null, note: null }, `${idem.key}:pay`);
        if (!pr.ok) notify(`品項已存好，但付款沒記到：${pr.error}`);
        else setPaid("");
      }
      setConfirm(false);
      // 全部成功：不用再按「知道了」，直接跳提示；有失敗才列出結果
      if (d.failed > 0) setResults(d.results);
      const okKeys = new Set(d.results.filter((x) => x.ok).map((x) => x.rowKey));
      const errs = new Map(d.results.filter((x) => !x.ok).map((x) => [x.rowKey, x.error ?? "建立失敗"]));
      setRows((rs) => {
        const left = rs.filter((r) => !okKeys.has(r.key) && !isBlank(r)).map((r) => ({ ...r, serverError: errs.get(r.key) }));
        return left.length ? left : [blankRow(supplierCurrency)];
      });
      // 存成功的列不能再被當成草稿帶回來（開新團時團號會變，舊的鍵也一起清）
      // （沒成功的列還在畫面上，等一下會自動再存成草稿）
      // 收到結果了：不用再提醒「可能已經存好」（有失敗的列還在畫面上，等一下會照常存成草稿）
      sentRef.current = undefined;
      try {
        localStorage.removeItem(draftKey);
        localStorage.removeItem(`daigou:bulk-draft:${targetId}`);
      } catch {}
      onSaved?.(targetId, d.created + d.already);
      setItemRev((n) => n + 1);
      if (d.failed === 0) onClosed?.(true);
      if (d.failed === 0) {
        idem.renew();
        toast(`已新增 ${d.created} 個採購品項${d.already ? `（${d.already} 列先前已建立）` : ""}`);
      } else {
        toast(`成功 ${d.created + d.already} 列、失敗 ${d.failed} 列，請修正後再按一次「批次新增」`, "error");
      }
      loadRoster(seriesId);
      router.refresh();
    } catch {
      notify("網路或伺服器沒有回應。可以直接再按一次，已建立的列不會重複新增。");
    } finally {
      setBusy(false);
    }
  }

  // 角色按鈕的 ✓ 只看現在選的品項（切到 S 娃時，吊娃點過的不算）
  const rosterSelected = new Set(rows.filter((r) => !r.spec.trim() && inCurrentType(r)).map((r) => r.characterId));
  const hasItemChars = !!itemChars && itemChars.length > 0;
  const typeName = types.find((x) => x.id === typeId)?.name ?? "";
  // 上面先列：這個品項設的角色；品項還沒設就列這個系列（其他品項）用到的角色；都沒有才列全部
  const focus: Opt[] | null = hasItemChars ? itemChars! : seriesChars.length ? seriesChars : null;
  // 上面：focus＋已經點了的其他角色；下面「其他角色」：其餘的
  const mainChips: Opt[] = focus ? [...focus, ...rosterAll.filter((c) => rosterSelected.has(c.id) && !focus.some((x) => x.id === c.id))] : roster;
  const otherChips: Opt[] = focus ? rosterAll.filter((c) => !mainChips.some((x) => x.id === c.id)) : [];

  return (
    <div className="space-y-4">
      {seriesOptions && (
        <div className="rounded-lg bg-ai-soft px-3 py-2 text-[14px]" data-testid="items-series-picker">
          {changingCat ? (
            <div className="space-y-2">
              <SeriesPicker series={seriesOptions} value={cat?.id ?? ""} prefix="這批商品的" noneLabel="不指定" onChange={(id) => { const x = seriesOptions.find((o) => o.id === id); setCat(x ? { id: x.id, name: x.name } : null); if (x) setChangingCat(false); }} />
              <button type="button" className="text-ai" onClick={() => setChangingCat(false)}>完成</button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <span>這批商品的系列：<b data-testid="items-series-name">{cat?.name ?? "不指定"}</b></span>
              <button type="button" className="min-h-9 shrink-0 rounded-lg border border-line bg-card px-3 text-ai" onClick={() => setChangingCat(true)}>換系列</button>
            </div>
          )}
          <p className="mt-1 text-[12px] text-mute">同一個代購一起買了別的系列？換系列再加就好，運費、付款還是同一團。</p>
        </div>
      )}
      {/* 1～3：系列、類型（供應商與採購團由這一團帶入） */}
      {/* 只有一個 IP（吉伊卡哇）時不用選，要換再按 */}
      {seriesList.length === 1 && !!seriesId && !showIp && newSeries === null && (
        <p className="-mb-1 text-right text-[12px] text-mute">IP：{seriesList[0].name}　<button type="button" className="text-ai" onClick={() => setShowIp(true)}>換／新增</button></p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className={seriesList.length === 1 && !!seriesId && !showIp && newSeries === null ? "hidden" : ""}>
          <label className="mb-1 block text-[13px] font-medium text-ink-2" htmlFor="bulk-series">IP（例：吉伊卡哇）</label>
          {newSeries === null ? (
            <div className="flex gap-2">
              <select id="bulk-series" className={inputCls} value={seriesId} onChange={(e) => setSeriesId(e.target.value)}>
                <option value="">請選擇 IP</option>
                {seriesList.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <Button onClick={() => setNewSeries("")}>新增</Button>
            </div>
          ) : (
            <form className="flex gap-2" onSubmit={async (e) => {
              e.preventDefault();
              const r = await saveSeriesAction(null, { name: newSeries });
              if (!r.ok) return notify(r.error);
              setSeriesList((l) => [...l, r.data]);
              setSeriesId(r.data.id);
              setNewSeries(null);
            }}>
              <input autoFocus className={inputCls} value={newSeries} onChange={(e) => setNewSeries(e.target.value)} placeholder="新 IP 名稱，例：排球少年" aria-label="新 IP 名稱" />
              <Button type="submit" variant="primary">建立</Button>
              <Button onClick={() => setNewSeries(null)}>取消</Button>
            </form>
          )}
        </div>
        <div>
          <label className="mb-1 block text-[13px] font-medium text-ink-2" htmlFor="bulk-type">品項</label>
          {newType === null ? (
            <select id="bulk-type" aria-label="品項" className={inputCls} value={typeId} onChange={(e) => (e.target.value === "__new__" ? setNewType("") : setTypeId(e.target.value))}>
              <option value="">請選品項</option>
              {/* 這個系列的品項排上面，共用的在下面；別的系列專屬的不列 */}
              {typesHere.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              {typesHere.length > 0 && typesShared.length > 0 && <option disabled value="__sep">──────</option>}
              {typesShared.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              <option value="__new__">＋ 新品項…</option>
            </select>
          ) : (
            <form className="flex gap-2" onSubmit={async (e) => {
              e.preventDefault();
              const r = await saveProductTypeQuickAction(newType, cat?.id ?? null);
              if (!r.ok) return notify(r.error);
              setTypes((l) => (l.some((x) => x.id === r.data.id) ? l : [...l, r.data]));
              setTypeId(r.data.id);
              setNewType(null);
            }}>
              <input autoFocus className={inputCls} value={newType} onChange={(e) => setNewType(e.target.value)} placeholder="例：吊娃、壓克力立牌" aria-label="新品項名稱" />
              <Button type="submit" variant="primary">建立</Button>
              <Button onClick={() => setNewType(null)}>取消</Button>
            </form>
          )}
        </div>
        <div>
          <label className="mb-1 block text-[13px] font-medium text-ink-2" htmlFor="bulk-currency">這批商品的幣別</label>
          <select
            id="bulk-currency"
            aria-label="這批商品的幣別"
            className={inputCls}
            value={supplierCurrency}
            onChange={(e) => {
              const v = e.target.value as Currency;
              setSupplierCurrency(v);
              // 整批一起換；之後要單獨改某一列，到那一列的細項改
              setRows((rs) => rs.map((r) => ({ ...r, currency: v, curSet: false })));
            }}
          >
            <option value="TWD">台幣</option>
            <option value="JPY">日幣</option>
          </select>
        </div>
      </div>

      {draft && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-tone-amber-300-2 bg-warn-soft px-3 py-2 text-[14px] text-warn" data-testid="bulk-draft">
          <span>
            上次{draft.cat || draft.typeName ? `在「${[draft.cat?.name, draft.typeName].filter(Boolean).join("、")}」` : ""}有 {draft.rows.length} 列還沒存（{fmtAgo(draft.at)}），要帶回來嗎？
            {draft.sent && (
              <span className="mt-1 block font-semibold text-bad" data-testid="bulk-draft-sent">
                上次按過儲存但沒收到結果，可能已經存好了：先<Link href={`/inventory/batches/${draft.sent.batchId}`} className="underline">看那一團</Link>，確定沒有再帶回來，免得重複。
              </span>
            )}
          </span>
          <span className="flex gap-2">
            <Button small onClick={dropDraft}>不要了</Button>
            <Button small variant="primary" onClick={restoreDraft}>帶回來</Button>
          </span>
        </div>
      )}
      {/* 4：快速加入角色 */}
      {seriesId && (
        <div className="rounded-xl border border-line bg-paper p-3">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-[13px]">
            <span className="font-medium text-ink-2">點角色加一列（再點一次拿掉）</span>
            {roster.length === 0 && <span className="text-mute">這個系列還沒有角色，直接在下方表格輸入新角色即可。</span>}
          </div>
          <div className="flex flex-wrap gap-1.5" data-testid="char-chips">
            {mainChips.map((c) => {
              const on = rosterSelected.has(c.id);
              return (
                <button key={c.id} type="button" aria-pressed={on} onClick={() => toggleCharacter(c.id)} className={`rounded-full border px-3 py-1 text-[14px] ${on ? "border-ai bg-ai text-on-fill" : "border-line bg-card text-ink-2 hover:border-ai"}`}>
                  {on ? "✓ " : "＋ "}
                  {c.name}
                </button>
              );
            })}
            {newChip === null ? (
              <button type="button" className="rounded-full border border-dashed border-ai px-3 py-1 text-[14px] text-ai" onClick={() => setNewChip("")} data-testid="new-char-chip">＋ 新角色</button>
            ) : (
              <span className="flex items-center gap-1.5">
                <input aria-label="新角色名字" data-keep autoFocus className={`${inputCls} h-9 w-32`} value={newChip} onChange={(e) => setNewChip(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addNewChip(); } }} placeholder="角色名字" />
                <Button small variant="primary" onClick={addNewChip}>加</Button>
                <button type="button" className="text-[13px] text-mute" onClick={() => setNewChip(null)}>取消</button>
              </span>
            )}
          </div>
          {cat && typeId && !hasItemChars && (
            <p className="mt-1.5 text-[12.5px] text-mute" data-testid="item-chars-hint">
              {typeName}還沒設角色{seriesChars.length ? "，先列這個系列用到的角色" : ""}。<Link href={`/catalog?open=${cat.id}`} className="text-ai underline">到系列目錄設定</Link>
            </p>
          )}
          {otherChips.length > 0 && (
            <div className="mt-2">
              <button type="button" className="text-[13px] text-ai" aria-expanded={showOthers} onClick={() => setShowOthers((x) => !x)} data-testid="other-chars-toggle">
                其他角色{showOthers ? " ▾" : `（${otherChips.length}）▸`}
              </button>
              {showOthers && (
                <div className="mt-1.5 flex flex-wrap gap-1.5" data-testid="other-chars">
                  {otherChips.map((c) => (
                    <button key={c.id} type="button" aria-pressed={false} onClick={() => toggleCharacter(c.id)} className="rounded-full border border-line bg-card px-3 py-1 text-[14px] text-ink-2 hover:border-ai">
                      ＋ {c.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {cat && <p className="mt-1 text-[12px] text-mute">新角色只加在「{cat.name}」這個系列，IP 的預設角色名單不變。</p>}
          {cat && typeId && types.some((x) => x.id === typeId) && (
            <TypeSetLine categoryId={cat.id} catName={cat.name} typeId={typeId} typeName={types.find((x) => x.id === typeId)!.name} roster={rosterAll} selected={[...rosterSelected]} itemChars={itemChars ?? []} />
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {focus ? (
              <Button small onClick={() => addCharacters(focus.map((c) => ({ characterId: c.id })))}>{hasItemChars ? `加入 ${typeName} 全部角色（${focus.length}）` : `加入這個系列的角色（${focus.length}）`}</Button>
            ) : (
              roster.length > 0 && <Button small onClick={() => addCharacters(roster.map((c) => ({ characterId: c.id })))}>加入全部角色</Button>
            )}
            <Button
              small
              onClick={async () => {
                const r = await lastUsedRosterAction(seriesId, batchId);
                if (!r.ok) return notify(r.error);
                if (!r.data || r.data.items.length === 0) return notify("這個系列還沒有在其他採購團使用過", "info");
                const tid = typeId || r.data.items[0]?.productTypeId || "";
                if (tid !== typeId) setTypeId(tid);
                await addCharacters(r.data.items.map((i) => ({ characterId: i.characterId, spec: i.spec })), { productTypeId: tid || null });
                toast(`已套用「${r.data.batch.code} ${r.data.batch.name}」的角色，價格與數量請逐列確認`, "info");
              }}
            >
              套用上次使用的角色
            </Button>
            {templates.length > 0 && (
              <select
                className="rounded-lg border border-field bg-card px-2 py-1 text-[13px]"
                value=""
                aria-label="套用系列範本"
                onChange={(e) => {
                  const t = templates.find((x) => x.id === e.target.value);
                  if (!t) return;
                  if (t.productTypeId) setTypeId(t.productTypeId);
                  addCharacters(t.items, { productTypeId: t.productTypeId ?? (typeId || null) });
                }}
              >
                <option value="">套用範本…</option>
                {templates.map((t) => <option key={t.id} value={t.id}>{t.name}（{t.items.length}）</option>)}
              </select>
            )}
          </div>
        </div>
      )}

      {/* 5：表格 */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14px]">
      <label className="flex items-center gap-2" data-testid="same-price">
        <span className="shrink-0 font-medium text-ink-2">整批設定單價</span><span className="shrink-0 text-mute">{typeName || "這批"}都是</span>
        <input
          className={`${inputCls} num w-28 text-right`}
          inputMode="numeric"
          aria-label="同一個單價"
          placeholder="單價"
          value={sameBy[typeId] ?? ""}
          onChange={(e) => setSameBy((m) => ({ ...m, [typeId]: e.target.value }))}
        />
        <span className="shrink-0 text-mute">{supplierCurrency === "JPY" ? "日幣" : "元"}</span>
      </label>
      {/* 套用全部：連自己改過單價的列也一起改成這個價（之後每一列還能再改） */}
      <Button
        small
        disabled={!sameOf({ ...blankRow(supplierCurrency), typeId })}
        onClick={() => {
          const v = sameOf({ ...blankRow(supplierCurrency), typeId });
          if (!v) return;
          setRows((rs) => rs.map((r) => (!isBlank(r) && (r.typeId ?? typeId) === typeId ? { ...r, unitCost: v, touched: false, hint: "" } : r)));
        }}
      >
        套用全部
      </Button>
      <span className="w-full text-[12px] text-mute">沒自己填單價的列都用這個價；按「套用全部」連改過的也一起改，之後每個角色還是可以單獨改。</span>
      </div>
      {/* 每個角色買一樣多：一次把這個品項的每一列數量改掉（不用一列一列按＋） */}
      <label className="flex items-center gap-2 text-[14px]" data-testid="same-qty">
        <span className="shrink-0">每個買</span>
        <input
          className={`${inputCls} num w-20 text-right`}
          inputMode="numeric"
          aria-label="每個買幾個"
          placeholder="1"
          value={sameQty}
          onChange={(e) => {
            const v = e.target.value.replace(/\D/g, "").slice(0, 4);
            setSameQty(v);
            if (v && Number(v) > 0) setRows((rs) => rs.map((r) => (!isBlank(r) && (r.typeId ?? typeId) === typeId ? { ...r, qty: v } : r)));
          }}
        />
        <span className="shrink-0 text-mute">個（下面每一列一起改，之後還可以單獨改）</span>
      </label>
      {joint && (
        <div className="rounded-xl border border-tone-purple-200 bg-tone-purple-50 p-3" data-testid="joint-owner-box">
          <label className="block text-[13px] font-medium text-ink-2">
            合資：這批全部設成
            <select aria-label="這批全部設成" className={`${inputCls} mt-1 min-h-11`} value={ownerAll} onChange={(e) => { setOwnerAll(e.target.value); setRows((rs) => rs.map((r) => ({ ...r, ownerId: undefined }))); }}>
              {joint.ops.map((o) => <option key={o.id} value={o.id}>{o.name} 的</option>)}
              <option value="">一起的（照比例分）</option>
            </select>
          </label>
          <p className="mt-1 text-[12px] text-mute">每一列下面也可以單獨改。</p>
          <p className="mt-1 text-[13px]" data-testid="joint-row-summary">{jointSum}</p>
        </div>
      )}
      <div ref={grid} data-tour="buy-grid" role="table" aria-label="批次新增採購品項" className="rounded-xl border border-line bg-card px-2 xl:rounded-none xl:border-0 xl:bg-transparent xl:px-0">
        <div aria-hidden className="grid grid-cols-[minmax(0,1fr)_4.5rem_6.25rem_1.25rem] gap-2 border-b border-line px-1 py-1.5 text-[12px] text-mute xl:hidden">
          <span>角色</span><span className="text-right">單價</span><span className="text-center">數量</span><span />
        </div>
        <div role="row" className="hidden border-b border-line pb-1 text-[13px] font-medium text-ink-2 xl:grid xl:grid-cols-[2rem_minmax(9rem,1.4fr)_minmax(6rem,1fr)_6.5rem_5.5rem_5rem_6.5rem_7rem_5.5rem] xl:gap-2">
          <span role="columnheader">#</span>
          <span role="columnheader">角色／款式</span>
          <span role="columnheader">規格（選填）</span>
          <span role="columnheader" className="text-right">單價</span>
          <span role="columnheader">幣別</span>
          <span role="columnheader" className="text-right">數量</span>
          <span role="columnheader" className="text-right">想賣價</span>
          <span role="columnheader" className="text-right">小計</span>
          <span role="columnheader"><span className="sr-only">操作</span></span>
        </div>
        {rows.map((r, i) => {
          const err = (showErrors || !isBlank(r) ? rowError(eff[i]) : null) ?? (dupKeys.has(r.key) ? "與上面的列角色與規格重複" : null) ?? r.serverError ?? null;
          const q = toInt(r.qty);
          const c = toInt(eff[i].unitCost);
          const sub = q !== null && c !== null && Number.isInteger(q) && Number.isInteger(c) ? q * c : null;
          const cell = (col: number) => ({ "data-row": i, "data-col": col, onKeyDown: (e: React.KeyboardEvent) => onKeyDown(e, i, col), onPaste: (e: React.ClipboardEvent) => onPaste(e, i, col) });
          const lbl = "sr-only";
          const lblX = "mb-0.5 block text-[12px] text-mute xl:sr-only"; // 展開的細項在手機上顯示標籤
          // 手機：規格、幣別、想賣價預設收起來（帶入的參考價也不自動打開），名稱下面寫摘要；點名稱才展開。幣別跟整批不一樣時直接打開提醒
          const extra = r.more || (r.currency !== supplierCurrency && !(sameOn(r) && !r.curSet)) ? "" : "hidden xl:block";
          const charName = r.characterId === "__new__" ? r.newName.trim() : nameOf(r.characterId);
          const rowTid = r.typeId ?? typeId;
          const typeName = types.find((x) => x.id === rowTid)?.name ?? "";
          // 照品項分組：品項跟上一列不一樣（而且表格裡有兩個以上品項）就加一個小標題
          const prevTid = i > 0 ? (rows[i - 1].typeId ?? typeId) : null;
          const head = multiType && !isBlank(r) && rowTid !== prevTid ? groupInfo.get(rowTid) : null;
          const spec = r.spec.trim() && r.spec.trim() !== cat?.name ? r.spec.trim() : "";
          const preview = charName ? [`${cat?.name ?? ""}${charName}`, typeName, spec].filter(Boolean).join(" ") : "";
          return (
            <Fragment key={r.key}>
            {head && (
              <div className={`flex items-baseline justify-between rounded-md bg-paper px-2 py-1.5 text-[14px] font-semibold ${i > 0 ? "mt-3 border-t-2 border-dashed border-line pt-2" : ""}`} data-testid="type-group" data-type={head.name}>
                {head.name || "沒選品項"}
                <span className="text-[12.5px] font-normal text-mute">{head.rows} 列，{head.qty} 件</span>
              </div>
            )}
            <div
              role="row"
              className={`grid grid-cols-[minmax(0,1fr)_4.5rem_6.25rem_1.25rem] items-start gap-x-2 gap-y-1.5 border-b border-line-2 px-1 py-2 last:border-b-0 xl:grid-cols-[2rem_minmax(9rem,1.4fr)_minmax(6rem,1fr)_6.5rem_5.5rem_5rem_6.5rem_7rem_5.5rem] xl:border-line-2 xl:px-0 xl:py-1.5 xl:last:border-b ${err && !isBlank(r) ? "bg-bad-soft/40 xl:bg-bad-soft/30" : ""}`}
              data-err={err && (!isBlank(r) || showErrors) ? (err.includes("單價") ? "u" : err.includes("數量") ? "q" : "c") : undefined}
              data-key={r.key}
            >
              <span className="num sr-only text-[12px] text-mute xl:not-sr-only xl:pt-2.5">第 {i + 1} 列</span>
              <div role="cell" className="min-w-0">
                <label className={lbl} htmlFor={`c-${r.key}`}>角色／款式</label>
                <select
                  id={`c-${r.key}`}
                  {...cell(0)}
                  className={inputCls}
                  value={r.characterId}
                  onChange={async (e) => {
                    const v = e.target.value;
                    // 單價、想賣價是上一個角色帶入的參考價（使用者沒動過）：換角色就清掉重抓，不能留著別的角色的價格
                    const auto = !r.touched && !!r.unitCost && r.hint.startsWith("參考");
                    update(r.key, { characterId: v, newName: v === "__new__" ? r.newName : "", qty: r.qty || (v ? "1" : ""), ...(auto ? { unitCost: "", salePrice: "", hint: "" } : {}) });
                    if (v && v !== "__new__" && (!r.unitCost || auto) && seriesId) {
                      update(r.key, { characterId: v, newName: "", loading: true });
                      const d = await rowDefaultsAction({ seriesId, productTypeId: (r.typeId ?? typeId) || null, supplierId, categoryId: cat?.id ?? null, characterIds: [v], specs: { [v]: r.spec || null } });
                      const df = d.ok ? d.data[0] : null;
                      setRows((rs) => rs.map((x) => (x.key === r.key ? { ...x, loading: false } : x)));
                      // 參考價回來時，只補在使用者還沒動過、也還沒填的欄位
                      if (df?.unitCost != null)
                        setRows((rs) =>
                          rs.map((x) =>
                            x.key !== r.key || x.touched || x.unitCost || x.characterId !== v
                              ? x
                              : { ...x, unitCost: String(df.unitCost), currency: df.currency as Currency, salePrice: x.salePrice || (df.salePriceTwd != null ? String(df.salePriceTwd) : ""), hint: `參考：${df.source}` },
                          ),
                        );
                    }
                  }}
                >
                  <option value="">選角色</option>
                  {rosterAll.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  <option value="__new__">＋ 輸入新角色／款式</option>
                </select>
                {r.characterId === "__new__" && (
                  <input className={`${inputCls} mt-1`} value={r.newName} onChange={(e) => update(r.key, { newName: e.target.value })} placeholder="新角色名稱" aria-label="新角色名稱" {...cell(0)} />
                )}
                {preview && (
                  <button type="button" className="mt-0.5 block max-w-full truncate text-left text-[11.5px] text-mute xl:pointer-events-none" onClick={() => update(r.key, { more: !r.more })} title="存好後的商品名稱；點一下填規格、日幣、想賣價" data-testid="name-preview">
                    {preview}{extra && r.salePrice.trim() ? <span className="xl:hidden">，想賣 {r.salePrice.trim()}</span> : null}<span className="text-ai xl:hidden">{extra ? "　＋細項" : "　收起"}</span>
                  </button>
                )}
                {joint && (
                  <select aria-label={`第 ${i + 1} 列 誰的`} className={`${inputCls} mt-1 min-h-9 py-1 text-[13px]`} value={ownerOf(r)} onChange={(e) => update(r.key, { ownerId: e.target.value })} data-testid="row-owner">
                    {joint.ops.map((o) => <option key={o.id} value={o.id}>{o.name} 的</option>)}
                    <option value="">一起的</option>
                  </select>
                )}
              </div>
              <div className={`order-last col-span-2 xl:order-none xl:col-span-1 ${extra}`} role="cell">
                <label className={lblX} htmlFor={`s-${r.key}`}>規格（選填）</label>
                <input id={`s-${r.key}`} {...cell(1)} className={inputCls} value={r.spec} onChange={(e) => update(r.key, { spec: e.target.value })} placeholder="例：萬聖節款" />
              </div>
              <div role="cell">
                <label className={lbl} htmlFor={`u-${r.key}`}>單價</label>
                <input id={`u-${r.key}`} {...cell(2)} className={`${inputCls} num text-right ${sameOn(r) ? "bg-tone-blue-100-2 placeholder:text-ink" : ""} ${err?.includes("單價") && !isBlank(r) ? "border-bad ring-1 ring-bad" : ""}`} inputMode="numeric" disabled={r.loading} placeholder={r.loading ? "讀取中…" : sameOn(r) ? sameOf(r)! : fill.get(r.key) ? `≈${fill.get(r.key)}` : undefined} value={sameOn(r) ? "" : fill.has(r.key) && !r.touched ? "" : r.unitCost} onFocus={() => !r.touched && !sameOn(r) && update(r.key, { touched: true })} onChange={(e) => update(r.key, { unitCost: e.target.value, hint: "", touched: true })} />
                {r.hint && !sameOn(r) && <span className="mt-0.5 hidden text-[11px] leading-tight text-mute xl:block">{r.hint}</span>}
              </div>
              <div role="cell" className={`order-last col-span-2 xl:order-none xl:col-span-1 ${extra}`}>
                <label className={lblX} htmlFor={`cur-${r.key}`}>幣別</label>
                <select id={`cur-${r.key}`} {...cell(3)} className={inputCls} value={sameOn(r) && !r.curSet ? supplierCurrency : r.currency} onChange={(e) => update(r.key, { currency: e.target.value as Currency, curSet: true })}>
                  <option value="JPY">日幣</option>
                  <option value="TWD">台幣</option>
                </select>
              </div>
              <div role="cell">
                <label className={lbl} htmlFor={`q-${r.key}`}>數量</label>
                <div className="flex items-center gap-0.5 xl:gap-1">
                  <button type="button" className="h-10 w-7 shrink-0 rounded-lg border border-line text-[17px] xl:hidden" aria-label={`第 ${i + 1} 列少一件`} onClick={() => update(r.key, { qty: String(Math.max(1, (toInt(r.qty) ?? 1) - 1)) })}>−</button>
                  <input id={`q-${r.key}`} {...cell(4)} className={`${inputCls} num px-1 text-center xl:px-2.5 xl:text-right ${err?.includes("數量") && !isBlank(r) ? "border-bad ring-1 ring-bad" : ""}`} inputMode="numeric" value={r.qty} onChange={(e) => update(r.key, { qty: e.target.value })} />
                  <button type="button" className="h-10 w-7 shrink-0 rounded-lg border border-line text-[17px] xl:hidden" aria-label={`第 ${i + 1} 列多一件`} onClick={() => update(r.key, { qty: String((toInt(r.qty) ?? 0) + 1) })}>＋</button>
                </div>
              </div>
              <div role="cell" className={`order-last col-span-2 xl:order-none xl:col-span-1 ${extra}`}>
                <label className={lblX} htmlFor={`p-${r.key}`}>想賣價（台幣）</label>
                <input id={`p-${r.key}`} {...cell(5)} className={`${inputCls} num text-right`} inputMode="numeric" disabled={r.loading} value={r.salePrice} onFocus={() => !r.touched && update(r.key, { touched: true })} onChange={(e) => update(r.key, { salePrice: e.target.value, touched: true })} placeholder="選填" />
              </div>
              <div role="cell" className="hidden xl:block xl:pt-2.5 xl:text-right">
                <span className="sr-only">小計</span>
                <span className="num font-medium">{sub === null ? "無" : eff[i].currency === "JPY" ? formatJpy(sub) : formatTwd(sub)}</span>
              </div>
              <div role="cell" className="flex justify-end gap-1 pt-2 xl:pt-1">
                <button type="button" className="hidden rounded-md px-2 py-1 text-[13px] text-ai hover:bg-ai-soft xl:inline" onClick={() => duplicateRow(r.key)} title="複製這一列的單價、幣別、數量到下一列（Ctrl+D）">複製</button>
                <button type="button" className="rounded-md text-[15px] text-mute hover:bg-bad-soft xl:px-2 xl:py-1 xl:text-[13px] xl:text-bad" onClick={() => removeRow(r.key)} aria-label={`刪除第 ${i + 1} 列`}><span className="xl:hidden">✕</span><span className="hidden xl:inline">刪除</span></button>
              </div>
              {!extra && (
                <div className="order-last col-span-4 text-right xl:hidden">
                  <button type="button" className="rounded-md px-2 py-1 text-[13px] text-ai" onClick={() => duplicateRow(r.key)}>複製這一列</button>
                </div>
              )}
              {err && !isBlank(r) && <p role="alert" className="order-last col-span-4 text-[13px] text-bad xl:col-span-9 xl:pl-[2.5rem]">{charName ? `${charName}：` : `第 ${i + 1} 列：`}{err}</p>}
            </div>
            </Fragment>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={addRow}>新增一列</Button>
        <Button onClick={() => setRows([blankRow(supplierCurrency)])} variant="ghost">清空</Button>
      </div>
      <p className="hidden text-[12px] text-mute xl:block">可以從 Excel 複製「角色、規格、單價、幣別、數量、對客售價」整塊貼到任一格；Enter 或 ↓ 移到下一列，Tab 切換欄位，Ctrl+D 複製這一列。空白列不會建立。</p>

      <div className="rounded-xl border border-line bg-card p-3" data-testid="lump-sum">
        <b className="text-[14px]">不知道單價？</b>
        <p className="text-[12px] text-mute">單價空著，填這批商品總共多少，存的時候平均分到每一件（之後知道再到「編輯」改）。</p>
        <label className="mt-1.5 flex items-center gap-2 text-[14px]">
          <span className="shrink-0">商品總額</span>
          <input className={`${inputCls} num w-32 text-right`} inputMode="numeric" aria-label="商品總額" value={lump} onChange={(e) => setLump(e.target.value)} placeholder="例：2700" />
          {fill.size > 0 && <span className="text-[13px] text-good" data-testid="lump-per">→ 每件約 {formatTwd(Number([...fill.values()][0]))}</span>}
        </label>
      </div>

      {/* 6：統計與送出 */}
      <div className="no-print sticky bottom-[calc(env(safe-area-inset-bottom)+4.5rem)] z-20 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-card px-4 py-3 shadow-sm md:bottom-4">
        <div className="text-sm">
          共 <b className="num">{stats.qty}</b> 件　
          {stats.jpy > 0 && <span className="num">{formatJpy(stats.jpy)} </span>}
          {stats.twd > 0 && <span className="num">{formatTwd(stats.twd)} </span>}
          {stats.jpy > 0 && <span className="text-mute">（約 {formatTwd(stats.approxTwd)}）</span>}
          {stats.invalid > 0 && <span className="ml-2 text-bad">{stats.invalid} 列需要修正</span>}
          {pay && pay.extraTwd > 0 && <span className="text-mute">＋運費 {formatTwd(pay.extraTwd)}＝<b className="text-ink">{formatTwd(grandTwd)}</b></span>}
        </div>
        {/* 手機：已付收在「付款資訊」，儲存列不會太高擋住表格；有填就直接顯示 */}
        {pay && !(payOpen || paid || overpaid) && (
          <button type="button" aria-expanded={false} onClick={() => setPayOpen(true)} className="min-h-10 rounded-lg border border-line px-3 text-[13.5px] text-ink-2 md:hidden" data-testid="pay-toggle">付款資訊 ▾</button>
        )}
        {pay && (
          <label className={`items-center gap-1.5 whitespace-nowrap text-sm ${payOpen || paid || overpaid ? "flex" : "hidden md:flex"}`}>
            <span className="shrink-0">已付</span>
            <input
              inputMode="numeric"
              aria-label="已付多少"
              className={`${inputCls} num h-10 w-24 text-right ${overpaid ? "border-bad bg-bad-soft" : ""}`}
              value={paid}
              onChange={(e) => setPaid(e.target.value.replace(/[^\d]/g, ""))}
              placeholder="0"
            />
            {overpaid && <span className="text-[12px] text-bad" data-testid="overpaid">比總額多</span>}
          </label>
        )}
        <Button
          variant="primary"
          disabled={!seriesId}
          onClick={() => {
            setShowErrors(true);
            // 有沒填好的：直接捲到那一格、游標放進去
            const jump = () =>
              requestAnimationFrame(() => {
                const row = grid.current?.querySelector<HTMLElement>("[data-err]");
                const k = row?.getAttribute("data-key");
                const f = row?.getAttribute("data-err");
                const el = k ? document.getElementById(`${f}-${k}`) : null;
                (el ?? row)?.scrollIntoView({ block: "center", behavior: "smooth" });
                if (el instanceof HTMLInputElement) {
                  // 跳過去時保留原本打的內容（不要被「一點就清空」清掉），全選讓人直接改
                  el.dataset.keep = "";
                  el.focus({ preventScroll: true });
                  el.select();
                  setTimeout(() => delete el.dataset.keep, 0);
                } else el?.focus({ preventScroll: true });
              });
            if (stats.valid === 0) {
              jump();
              return notify(stats.invalid ? "還有資料需要修正，已經跳到那一格" : "請至少填寫一列：先點上面的角色");
            }
            if (dupKeys.size) return notify("有重複的角色與規格，請修正後再送出");
            // 一般情況直接存；有新角色、單價特別高或有不完整的列，才多確認一次
            const ok = eff.filter((r) => !isBlank(r) && !rowError(r));
            // 一次存好幾個品項、或有填已付：也先給確認清單（照品項分組）
            const risky = stats.invalid > 0 || multiType || paidAmount() > 0 || ok.some((r) => r.characterId === "__new__" || (r.currency === "JPY" ? toInt(r.unitCost)! >= 100000 : toInt(r.unitCost)! >= 20000));
            if (risky) setConfirm(true);
            else submit();
          }}
          loading={busy && !confirm}
        >
          儲存 {stats.valid} 項
        </Button>
      </div>

      {seriesId && (
        <details className="text-[13px] text-ink-2">
          <summary className="cursor-pointer select-none text-mute">常買同一組角色？存成範本</summary>
          <div className="mt-2">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            // 範本只存現在選的品項那一組（一次買好幾個品項時不混在一起）
            const items = rows.filter((r) => r.characterId && r.characterId !== "__new__" && inCurrentType(r)).map((r) => ({ characterId: r.characterId, spec: r.spec.trim() || null }));
            if (!items.length) return notify("表格中沒有已存在的角色可以存成範本（新角色請先建立）");
            const r = await saveTemplateAction({ seriesId, name: tplName, productTypeId: typeId || null, items });
            if (!r.ok) return notify(r.error);
            toast(`已儲存範本「${tplName}」`);
            setTplName("");
            loadRoster(seriesId);
          }}
        >
          <label className="text-[13px] text-ink-2">
            範本名稱（只存角色與規格）
            <input className={`${inputCls} mt-1`} value={tplName} onChange={(e) => setTplName(e.target.value)} placeholder="範本名稱，例：三本柱" />
          </label>
          <Button type="submit" disabled={!tplName.trim()}>儲存範本</Button>
        </form>
          </div>
        </details>
      )}

      <Modal
        open={confirm}
        onClose={() => !busy && setConfirm(false)}
        title="確認一下"
        wide
        footer={
          <>
            <Button onClick={() => setConfirm(false)} disabled={busy}>返回修改</Button>
            <Button variant="primary" loading={busy} onClick={submit}>沒問題，儲存 {stats.valid} 項</Button>
          </>
        }
      >
        <p className="mb-2 text-sm text-ink-2">
          要存 {stats.valid} 項、共 {stats.qty} 件到這一團（還不算付款或到貨）。
          {stats.invalid > 0 && <span className="text-bad"> 另有 {stats.invalid} 列資料不完整，不會送出。</span>}
        </p>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-mute"><th className="py-1">角色／款式</th><th>規格</th><th className="text-right">單價</th><th className="text-right">數量</th><th className="text-right">小計</th></tr>
          </thead>
          <tbody>
            {eff.filter((r) => !isBlank(r) && !rowError(r)).map((r, i, all) => {
              const q = toInt(r.qty)!;
              const c = toInt(r.unitCost)!;
              const tid = r.typeId ?? typeId;
              const head = multiType && (i === 0 || (all[i - 1].typeId ?? typeId) !== tid);
              return (
                <Fragment key={r.key}>
                {head && (
                  <tr className="border-t-2 border-line" data-testid="confirm-group">
                    <td colSpan={5} className="pt-2 pb-1 font-semibold">{types.find((x) => x.id === tid)?.name || "沒選品項"}</td>
                  </tr>
                )}
                <tr className="border-t border-line-2">
                  <td className="py-1">{r.characterId === "__new__" ? <>{r.newName}<span className="ml-1 text-[12px] text-info">（新角色）</span></> : nameOf(r.characterId)}</td>
                  <td>{r.spec || "無"}</td>
                  <td className="num text-right">
                    {r.currency === "JPY" ? formatJpy(c) : formatTwd(c)}
                    {(r.currency === "JPY" ? c >= 100000 : c >= 20000) && <span className="block text-[12px] font-medium text-bad"><Icon name="warn" /> 單價很高，請確認</span>}
                  </td>
                  <td className="num text-right">{q}</td>
                  <td className="num text-right">{r.currency === "JPY" ? formatJpy(q * c) : formatTwd(q * c)}</td>
                </tr>
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {pay && (
          <div className="mt-3 space-y-1 border-t-2 border-line pt-2 text-sm" data-testid="confirm-pay">
            {pay.extraTwd > 0 && <p className="flex justify-between"><span>運費</span><span className="num">{formatTwd(pay.extraTwd)}</span></p>}
            <p className="flex justify-between font-semibold"><span>總額</span><span className="num">{formatTwd(grandTwd)}</span></p>
            <p className="flex justify-between"><span>已付{paidAmount() > 0 ? "（會記成這團的付款）" : ""}</span><span className="num">{paidAmount() > 0 ? formatTwd(paidAmount()) : "還沒付"}</span></p>
            {overpaid && <p className="font-medium text-bad"><Icon name="warn" /> 已付比總額多 {formatTwd(paidAmount() - grandTwd)}，確定嗎？</p>}
          </div>
        )}
      </Modal>

      <Modal open={!!results} onClose={closeResults} title="有幾項沒存成功" footer={<Button variant="primary" onClick={closeResults}>知道了</Button>}>
        {results && (
          <ul className="space-y-1 text-sm">
            {results.map((x) => (
              <li key={x.rowKey} className={x.ok ? "text-good" : "text-bad"}>
                {x.ok ? (x.already ? "先前已建立：" : "已新增：") : "失敗："}
                {x.productName ?? ""}
                {x.error ? x.error : ""}
              </li>
            ))}
          </ul>
        )}
        {results?.some((x) => !x.ok) && <p className="mt-3 text-[13px] text-mute">失敗的列留在表格中，修正後再按「批次新增」即可；成功的列不會重複新增。</p>}
      </Modal>
    </div>
  );
}
