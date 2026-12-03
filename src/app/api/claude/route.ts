// 給 Claude 用的入口：用設定頁產生的鑰匙，在 Claude 對話裡直接記帳／查詢
import { tx } from "@/server/db";
import { appUrl } from "@/server/line";
import { handleEvent, type BotMessage } from "@/server/services/linebot";
import { CLAUDE_HELP, claudeUserId, toClaude, verifyClaudeToken } from "@/server/services/claude-api";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  return new Response(CLAUDE_HELP, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

export async function POST(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  let body: { text?: unknown; tap?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return Response.json({ error: "內容要是 JSON：{\"text\": \"...\"} 或 {\"tap\": \"...\"}" }, { status: 400 });
  }
  const text = typeof body.text === "string" ? body.text.slice(0, 4000) : undefined;
  const tap = typeof body.tap === "string" ? body.tap.slice(0, 300) : undefined;
  if (!text && !tap) return Response.json({ error: "要有 text 或 tap" }, { status: 400 });
  try {
    const out: BotMessage[] | null = await tx(
      async (t): Promise<BotMessage[] | null> => {
        const op = await verifyClaudeToken(t, token);
        if (!op) return null;
        const eventId = `claude-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        return (await handleEvent(t, { lineUserId: claudeUserId(op), eventId, text, postback: tap, displayName: "Claude" }, appUrl())) ?? [];
      },
      { timeout: 50_000 },
    );
    if (out === null) return Response.json({ error: "鑰匙不對或已停用，請到 APP 設定重新產生" }, { status: 401 });
    return Response.json({ messages: toClaude(out) });
  } catch (e) {
    console.error("[claude-api]", e);
    return Response.json({ error: "系統出了點問題，等一下再試" }, { status: 500 });
  }
}
