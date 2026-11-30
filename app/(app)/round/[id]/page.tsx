import { createClient } from "@/lib/supabase/server";
import { HoleRecorder } from "@/components/HoleRecorder";
import { BackButton } from "@/components/BackButton";
import { RoundCourseEditor } from "@/components/RoundCourseEditor";
import { RoundNotFoundRedirect } from "@/components/RoundNotFoundRedirect";
import { computeRoundDriverStats } from "@/lib/roundDriverStats";

interface Props {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ view?: string }>;
}

interface CourseHole {
  hole_number: number;
  par: number;
}

export default async function RoundDetailPage({ params, searchParams }: Props) {
  const { id } = await params;
  const { view } = await searchParams;
  const pastView = view === "past";
  const supabase = await createClient();
  // middleware が認証検証済 → Cookie 読みのみの getSession() で高速化。
  const { data: { session } } = await supabase.auth.getSession();
  const user = session?.user ?? null;

  const [{ data: round }, { data: profile }] = await Promise.all([
    supabase
      .from("rounds")
      .select("*, golf_courses(course_type), course_tees(green_type)")
      .eq("id", id)
      .eq("user_id", user!.id)
      .single(),
    supabase
      .from("profiles")
      .select("input_mode")
      .eq("id", user!.id)
      .maybeSingle(),
  ]);

  // 削除済み等でDB上に存在しない場合は 404 にせず、端末側の古い自動復帰
  // スナップショットを破棄した上でホームへ戻す（同じ存在しないラウンドへの
  // 自動復帰ループを防ぐ）。
  if (!round) return <RoundNotFoundRedirect roundId={id} />;

  const inputMode: "post_round" | "realtime" =
    profile?.input_mode === "realtime" ? "realtime" : "post_round";

  const courseType: string = (round.golf_courses as { course_type?: string } | null)?.course_type ?? "18H";

  // ── courseHoles をコースタイプ・セクションに応じて構築 ──────────────
  let courseHoles: CourseHole[] | undefined;

  if (round.golf_course_id) {
    if (courseType === "27H" && round.out_section && round.in_section) {
      // 27H: 前半（outSection 1-9番）＋ 後半（inSection 1-9番 → 10-18番に変換）
      const [{ data: outData }, { data: inData }] = await Promise.all([
        supabase
          .from("course_holes")
          .select("hole_number, par")
          .eq("course_id", round.golf_course_id)
          .eq("course_section", round.out_section)
          .order("hole_number"),
        supabase
          .from("course_holes")
          .select("hole_number, par")
          .eq("course_id", round.golf_course_id)
          .eq("course_section", round.in_section)
          .order("hole_number"),
      ]);
      courseHoles = [
        ...(outData ?? []),
        ...(inData ?? []).map((h) => ({ ...h, hole_number: h.hole_number + 9 })),
      ];
    } else if (courseType === "36H" && round.out_section) {
      // 36H: 選択したコース（18番分）
      const { data } = await supabase
        .from("course_holes")
        .select("hole_number, par")
        .eq("course_id", round.golf_course_id)
        .eq("course_section", round.out_section)
        .order("hole_number");
      courseHoles = data ?? undefined;
    } else {
      // 18H: 単一セクション前提のため course_section に依存せず course_id の全ホールを取得。
      // （course_holes が '' 以外の course_section で登録されていても確実に18行取れる）
      const { data } = await supabase
        .from("course_holes")
        .select("hole_number, par")
        .eq("course_id", round.golf_course_id)
        .order("hole_number");
      courseHoles = data ?? undefined;
    }
  }

  // green_type: course_tees uses Japanese labels; the green_centers table is
  // constrained to 'main' / 'sub'. Map here once so HoleRecorder and dialog
  // never have to reason about the Japanese values.
  const rawGreenType = (round.course_tees as { green_type?: string } | null)?.green_type ?? null;
  const greenType: "main" | "sub" =
    rawGreenType === "サブグリーン" ? "sub" : "main";

  const { data: holes } = await supabase
    .from("holes")
    .select("*, shots(*)")
    .eq("round_id", id)
    .order("hole_number");

  // 論理削除済み（deleted_at 有り）のショットは画面に渡さない。ラウンド画面で
  // 「直前の記録を取り消す」と deleted_at が立つため、再訪時に復活させないための
  // フィルタ。クエリ自体は変えず、取得後に落とす。
  const holesAlive = (holes ?? []).map((h) => {
    const row = h as { shots?: { deleted_at?: string | null }[] };
    return { ...h, shots: (row.shots ?? []).filter((s) => s.deleted_at == null) };
  });

  // このラウンドのドライバー(1W)飛距離サマリ（最長・平均）。結果カードの表示用。
  const { maxDriverYards, avgDriverYards } = computeRoundDriverStats(holesAlive);

  // Pre-fetch existing green centers for this course + green_type so the
  // round-UI can immediately reflect "registered" state on each hole tab.
  const initialGreenCenters: Record<number, { lat: number; lng: number }> = {};
  if (round.golf_course_id) {
    const { data: centers } = await supabase
      .from("green_centers")
      .select("hole_number, latitude, longitude")
      .eq("course_id", round.golf_course_id)
      .eq("green_type", greenType);
    for (const c of centers ?? []) {
      initialGreenCenters[c.hole_number as number] = {
        lat: c.latitude as number,
        lng: c.longitude as number,
      };
    }
  }

  return (
    <div className="max-w-lg mx-auto px-4 py-2 space-y-2">
      <div className="pt-2 flex items-start gap-3">
        <BackButton />
        <div className="flex-1 min-w-0">
          {/* コース名は省略せず折り返して全文表示する（旧シェアボタンは結果カード下へ移設）。 */}
          <h1 className="text-xl font-bold text-green-800 break-words">{round.course_name}</h1>
          <RoundCourseEditor
            roundId={round.id}
            initialGolfCourseId={round.golf_course_id ?? null}
            initialCourseName={round.course_name ?? ""}
            initialCourseTeeId={round.course_tee_id ?? null}
            initialOutSection={round.out_section ?? ""}
            initialInSection={round.in_section ?? ""}
          />
          <p className="text-sm text-green-500">
            {new Date(round.date).toLocaleDateString("ja-JP")}
          </p>
        </div>
      </div>

      <HoleRecorder
        roundId={id}
        initialHoles={holesAlive}
        startHole={round.start_hole ?? 1}
        mode={(round.mode ?? "shot") as "shot" | "score"}
        windDirection={round.wind_direction ?? null}
        windSpeed={round.wind_speed ?? null}
        courseRating={round.course_rating ?? null}
        slopeRating={round.slope_rating ?? null}
        courseHoles={courseHoles}
        golfCourseName={round.course_name ?? ""}
        inputMode={inputMode}
        golfCourseId={round.golf_course_id ?? null}
        greenType={greenType}
        initialGreenCenters={initialGreenCenters}
        pastView={pastView}
        roundDate={round.date ?? ""}
        avgDriverYards={avgDriverYards}
        maxDriverYards={maxDriverYards}
      />
    </div>
  );
}
