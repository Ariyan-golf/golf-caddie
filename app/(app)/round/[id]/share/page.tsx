import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { RecordSharePanel } from "@/components/RecordSharePanel";
import { RoundNotFoundRedirect } from "@/components/RoundNotFoundRedirect";
import { computeRoundDriverStats } from "@/lib/roundDriverStats";

interface Props {
  params: Promise<{ id: string }>;
}

// スコアフォト画面（ラウンド結果画面の「📸 スコアフォトを作る」から遷移）。
// DB からラウンドとホールを読み直して RecordShareCard のプレビューとシェア操作を出す。
export default async function RoundSharePage({ params }: Props) {
  const { id } = await params;
  const supabase = await createClient();
  // middleware が認証検証済 → Cookie 読みのみの getSession() で高速化（ラウンド詳細と同じ）。
  const { data: { session } } = await supabase.auth.getSession();
  const user = session?.user ?? null;

  const { data: round } = await supabase
    .from("rounds")
    .select("id, course_name, date, total_score")
    .eq("id", id)
    .eq("user_id", user!.id)
    .single();

  if (!round) return <RoundNotFoundRedirect roundId={id} />;

  const { data: holes } = await supabase
    .from("holes")
    .select("hole_number, par, score, putts, shots(club, distance_yards, deleted_at)")
    .eq("round_id", id)
    .order("hole_number");

  const { maxDriverYards, maxDriverHole, avgDriverYards } = computeRoundDriverStats(holes ?? []);

  // スコアカード型カード用に、ホール別の par / スコア / パットを整形して渡す。
  const shareHoles = (holes ?? []).map((h) => ({
    holeNumber: h.hole_number as number,
    par: h.par as number,
    score: (h.score as number | null) ?? null,
    putts: (h.putts as number | null) ?? null,
  }));

  const backHref = `/round/${id}?view=past`;

  return (
    <div className="max-w-lg mx-auto px-4 py-2 space-y-3">
      <div className="pt-2 flex items-start gap-3">
        {/* 履歴の「戻る」ではなく、必ず過去ラウンド表示の結果画面へ移動する。 */}
        <Link
          href={backHref}
          replace
          aria-label="結果画面に戻る"
          className="flex items-center gap-1.5 px-2 py-2 rounded-md
                     text-green-700 hover:bg-green-50 active:bg-green-100
                     active:scale-95 transition-colors"
        >
          <ChevronLeft className="w-5 h-5" />
          <span className="text-sm font-medium">戻る</span>
        </Link>
        <div className="flex-1 min-w-0">
          <h1 className="text-xl font-bold text-green-800">📸 スコアフォト</h1>
          <p className="text-sm text-green-600 break-words">{round.course_name}</p>
          <p className="text-sm text-green-500">
            {new Date(round.date).toLocaleDateString("ja-JP")}
          </p>
        </div>
      </div>

      <RecordSharePanel
        courseName={round.course_name ?? ""}
        roundDate={round.date}
        totalScore={round.total_score ?? null}
        maxDriverYards={maxDriverYards}
        avgDriverYards={avgDriverYards}
        maxDriverHole={maxDriverHole}
        holes={shareHoles}
      />
    </div>
  );
}
