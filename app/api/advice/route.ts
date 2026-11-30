import { anthropic, GOLF_SYSTEM_PROMPT } from "@/lib/anthropic";
import { createClient } from "@/lib/supabase/server";
import { getClubAverages } from "@/lib/club-averages";
import { NextResponse } from "next/server";
import { isAiApiEnabled, AI_API_DISABLED_MESSAGE } from "@/lib/aiApi";
import type { ClubAdviceRequest } from "@/types";
import { CLUB_LABELS } from "@/types";

export async function POST(request: Request) {
  // Claude API を使う機能は有料機能開始まで一時停止中（lib/aiApi.ts）。
  // 停止中は認証・DB・Claude API のいずれにも触れずに「停止中」を返す。
  if (!isAiApiEnabled()) {
    return NextResponse.json({ error: AI_API_DISABLED_MESSAGE, disabled: true }, { status: 503 });
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body: ClubAdviceRequest = await request.json();

  // Fetch user's club averages for personalization（生 shots から都度集計）
  const clubAverages = await getClubAverages(supabase, user.id);

  const userStatsText = clubAverages?.length
    ? `\n\nこのユーザーの実績データ:\n` +
      clubAverages
        .map(
          (r) =>
            `- ${CLUB_LABELS[r.club as keyof typeof CLUB_LABELS] ?? r.club}: 平均${Math.round(r.average_distance_meters * 1.09361)}y（${r.shot_count}打実績）`
        )
        .join("\n")
    : "";

  const prompt = `以下の状況で最適な番手をアドバイスしてください。

ピンまでの距離: ${body.distanceToPin}ヤード
${body.windSpeed ? `風速: ${body.windSpeed}m/s` : ""}
${body.windDirection ? `風向: ${body.windDirection}` : ""}
${body.elevation !== undefined ? `高低差: ${body.elevation > 0 ? "+" : ""}${body.elevation}m（打ち上げ/打ち下ろし）` : ""}
${body.conditions ? `コース状況: ${body.conditions}` : ""}
${userStatsText}

以下のJSON形式で回答してください:
{
  "recommendedClub": "番手のキー（例: 7iron）",
  "alternativeClub": "代替番手のキー",
  "reasoning": "選択理由（2〜3文）",
  "tips": ["アドバイス1", "アドバイス2", "アドバイス3"]
}

番手キーは 1w, 3w, 5w, 7w, 9w, u2, u3, u4, u5, u6, u7, 2i, 3i, 4i, 5i, 6i, 7i, 8i, 9i, pw, aw, gw, sw, lw のいずれかを使用してください。`;

  const message = await anthropic.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 600,
    system: GOLF_SYSTEM_PROMPT,
    messages: [{ role: "user", content: prompt }],
  });

  const text = message.content[0].type === "text" ? message.content[0].text : "";

  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return NextResponse.json({ error: "AI応答の解析に失敗しました" }, { status: 500 });
  }

  const advice = JSON.parse(jsonMatch[0]);
  return NextResponse.json(advice);
}
