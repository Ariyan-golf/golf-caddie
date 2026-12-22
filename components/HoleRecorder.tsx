"use client";

import { useState, useRef, useEffect } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { ShotRecorder } from "./ShotRecorder";
import type { Club, FairwayResult } from "@/types";
import { CLUBS, CLUB_LABELS } from "@/types";
import { calculateDistance, metersToYards } from "@/lib/distance";
import { stopGpsTracking, getBestShotPosition, startShotWatch, stopShotWatch, awaitHighAccuracyFix, getShotWatchTimeoutMs, GOOD_ACCURACY_M, DEFAULT_ACCURACY_TIMEOUT_MS, type GpsPoint } from "@/lib/gps";
import { isBetaMode } from "@/lib/betaMode";
import { getScoreColor, getScoreSymbol } from "@/lib/scoreColor";
import { putHole, putShot, putScoreUpdate, putShotUpdate, putRoundUpdate, putShotDistance, getAllShots as getPendingShots, deleteShot as deletePendingShot, deleteShotUpdate as deletePendingShotUpdate } from "@/lib/offline/db";
import { saveActiveRound, clearActiveRound, readActiveRound, type ActiveRoundSnapshot } from "@/lib/activeRound";
import { hasPendingForRound } from "@/lib/offline/pending";
import { analyzeRound } from "@/lib/roundAnalysis";
import { isAiApiEnabled } from "@/lib/aiApi";
import Link from "next/link";
import { GpsIndicator } from "./GpsIndicator";
import { CompactCompass } from "./CompactCompass";
import { GuestResultOverlay } from "./GuestResultOverlay";

// ── Local types ─────────────────────────────────────────────────────

interface Shot {
  id: string;
  shot_number: number;
  club: string | null;
  club_auto_set?: boolean | null;
  distance_yards: number | null;
  lie_type: string | null;
  ball_shape: string | null;
  ball_direction: string | null;
  start_lat: number | null;
  start_lng: number | null;
}

interface Hole {
  id: string;
  hole_number: number;
  par: number;
  score: number | null;
  putts: number | null;
  penalties: number | null;
  fairway_result: FairwayResult | null;
  shots: Shot[];
}

interface CourseHole {
  hole_number: number;
  par: number;
}

interface HoleRecorderProps {
  roundId: string;
  initialHoles: Hole[];
  startHole?: number;
  mode?: "shot" | "score";
  windDirection?: string | null;
  windSpeed?: string | null;
  courseRating?: number | null;
  slopeRating?: number | null;
  courseHoles?: CourseHole[];
  golfCourseName?: string;
  inputMode?: "post_round" | "realtime";
  golfCourseId?: string | null;
  greenType?: "main" | "sub";
  initialGreenCenters?: Record<number, { lat: number; lng: number }>;
  pastView?: boolean;
  roundDate?: string;
  avgDriverYards?: number | null;
  maxDriverYards?: number | null;
}

interface RoundShotEntry {
  holeNumber: number;
  club: string;
  yards: number;
  meters: number;
}

interface LastShotMemo {
  holeNumber: number;
  shotNumber: number;
  distanceYards: number;
  distanceMeters: number;
  // 「直前の1件の取り消し」用。保存した行を特定するため id を端末側で先に決め、
  // オンライン INSERT にもオフラインバッファにも同じ id を渡す。
  shotId: string;
  holeId: string;
  // 保存した番手（パー4/5の第1打は自動で "1w"、それ以外は null）。
  // 「1W（自動）▸変更」で付け替えるとここも更新し、clubAutoSet は false になる。
  club: string | null;
  clubAutoSet: boolean;
  // true = まだサーバーへ送っていない（端末バッファのみに存在する）状態。
  // 取り消し方が変わる：サーバー行は論理削除、未送信分はバッファから取り下げる。
  pendingOffline: boolean;
}

type Phase = "par_select" | "shooting" | "putt_select" | "score_entry";

// ── Helpers ──────────────────────────────────────────────────────────

const WOOD_CLUBS:  Club[] = ["1w", "3w", "5w", "7w", "9w"];
const UTIL_CLUBS:  Club[] = ["u2", "u3", "u4", "u5", "u6", "u7"];
const IRON_CLUBS:  Club[] = ["2i", "3i", "4i", "5i", "6i", "7i", "8i", "9i"];
const WEDGE_CLUBS: Club[] = ["pw", "aw", "gw", "sw", "lw"];

// Ball shape (球筋): 7 values per spec — incl. mishits トップ/チョロ
export const BALL_SHAPE_OPTIONS = [
  "フック", "ドロー", "ストレート", "フェード", "スライス", "トップ", "チョロ",
] as const;
export const BALL_SHAPE_SHORT: Record<string, string> = {
  "フック": "フック", "ドロー": "ドロー", "ストレート": "ST",
  "フェード": "フェード", "スライス": "スライス", "トップ": "トップ", "チョロ": "チョロ",
};

// Ball direction (左右): 3 values, separate from ball_shape
export const BALL_DIRECTION_OPTIONS = ["左", "真っ直ぐ", "右"] as const;

// ── Lie: 2-stage system ──────────────────────────────────────────────

const LIE_S1 = ["fairway", "right", "left", "short", "over"] as const;
type LieS1 = typeof LIE_S1[number];
const LIE_S1_LABEL: Record<LieS1, string> = {
  fairway: "FW", right: "右", left: "左", short: "ショート", over: "オーバー",
};

const LIE_S2 = ["ob", "penalty", "bunker", "rough"] as const;
type LieS2 = typeof LIE_S2[number];
const LIE_S2_LABEL: Record<LieS2, string> = {
  ob: "OB", penalty: "ペナ", bunker: "バンカー", rough: "ラフ",
};

// Legacy lie_type values from old system
const LEGACY_LIE_SHORT: Record<string, string> = {
  tee: "T", fw: "FW", rough: "RF", ob: "OB", bunker: "BK", trees: "林", green: "GR", other: "他",
};

function lieLabelShort(lieType: string | null): string {
  if (!lieType) return "ライ";
  if (lieType === "fairway") return "FW";
  const parts = lieType.split(":");
  if (parts.length >= 2) {
    const [s1, s2, count] = parts;
    const s1label = LIE_S1_LABEL[s1 as LieS1] ?? s1;
    const s2label = LIE_S2_LABEL[s2 as LieS2] ?? s2;
    return count ? `${s1label}${s2label}×${count}` : `${s1label}${s2label}`;
  }
  return LEGACY_LIE_SHORT[lieType] ?? lieType;
}

function parseLieParts(lieType: string | null): { s1: LieS1 | null; s2: LieS2 | null; count: number | null } {
  if (!lieType) return { s1: null, s2: null, count: null };
  const parts = lieType.split(":");
  const s1 = LIE_S1.includes(parts[0] as LieS1) ? (parts[0] as LieS1) : null;
  const s2 = parts[1] && LIE_S2.includes(parts[1] as LieS2) ? (parts[1] as LieS2) : null;
  const count = parts[2] ? parseInt(parts[2]) : null;
  return { s1, s2, count };
}

// パー4・パー5の第1打を自動で1W（ドライバー）として保存するかどうか。
//   - 対象はアプリ上で「第1打」として保存されるショット（shot_number=1）のみ。
//   - パーが仮の初期値のときは自動設定しない。holes.par はコースデータ（course_holes）
//     があればその値、無ければ 4 で作られるため、「コースデータ無し かつ パー4」は
//     ユーザーが変更していない仮の値とみなす（ユーザーが4を選び直した場合も区別できず、
//     自動設定しない側に倒す）。
function shouldAutoSetDriver(
  shotNumber: number,
  hole: { hole_number: number; par: number },
  courseHoles: CourseHole[] | undefined,
): boolean {
  if (shotNumber !== 1) return false;
  if (hole.par !== 4 && hole.par !== 5) return false;
  const hasCoursePar = courseHoles?.some((c) => c.hole_number === hole.hole_number) ?? false;
  if (!hasCoursePar && hole.par === 4) return false;
  return true;
}

function scoreLabel(score: number, par: number) {
  const d = score - par;
  if (d <= -2) return { text: `${score} (イーグル)`, cls: "bg-yellow-100 text-yellow-700" };
  if (d === -1) return { text: `${score} (バーディ)`, cls: "bg-red-100 text-red-600" };
  if (d === 0)  return { text: `${score} (パー)`,     cls: "bg-green-100 text-green-700" };
  if (d === 1)  return { text: `${score} (ボギー)`,   cls: "bg-blue-100 text-blue-600" };
  if (d === 2)  return { text: `${score} (ダブル)`,   cls: "bg-purple-100 text-purple-600" };
  return { text: `${score} (+${d})`, cls: "bg-gray-100 text-gray-600" };
}

// 先回り（pre-guard）方式の中核。通信を投げる前にこれで圏外判定し、true なら
// Supabase/API を一切呼ばず直接ローカルバッファ（lib/offline/db.ts）へ書く。
// 機内モードで通信が走ると iOS が「データにアクセスするには…」ダイアログを出すため、
// 通信前にここで止めるのが目的。判定ロジックはこの1関数に集約する。
function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

// Supabase の insert/upsert は通信失敗時、例外を throw するか {error} を返すか
// 環境依存。ここでは「圏外（navigator.onLine === false）」または message が
// ネットワーク系のときだけ true を返し、それ以外（RLS/CHECK/FK 等のDBエラー）は
// false＝従来どおりのエラー表示に流す。引数は supabase の error オブジェクト・
// 例外・文字列いずれも受け付ける。pre-guard をすり抜けた「オンライン中の瞬断」用の
// 事後フォールバックとして残す。
function isNetworkFailure(errOrException: unknown): boolean {
  if (isOffline()) return true;
  const msg =
    errOrException instanceof Error
      ? errOrException.message
      : errOrException && typeof errOrException === "object" && "message" in errOrException
        ? String((errOrException as { message: unknown }).message)
        : String(errOrException ?? "");
  return /Failed to fetch|NetworkError|Load failed/i.test(msg);
}

// 進行中ラウンドの端末スナップショット（snap）を、サーバー値(server)へ補完する。
// サーバーがまだ持たない（圏外で未同期の）打数/パットだけを埋め、サーバーに値が
// あればサーバー優先で上書きしない。snap が無ければ server をそのまま返す。
// useState 初期化子で同期的に呼び、復元時の画面ちらつきを防ぐ（D）。
function mergeRestoredHoles(server: Hole[], snap: ActiveRoundSnapshot | null): Hole[] {
  if (!snap) return server;
  return server.map((h) => {
    const s = snap.holes.find((x) => x.hole_number === h.hole_number);
    if (!s) return h;
    const score = h.score === null && s.score != null ? s.score : h.score;
    const putts = h.putts === null && s.putts != null ? s.putts : h.putts;
    return score === h.score && putts === h.putts ? h : { ...h, score, putts };
  });
}

// ── Main component ──────────────────────────────────────────────────

export function HoleRecorder({ roundId, initialHoles, startHole = 1, mode = "shot", windDirection, windSpeed, courseRating, slopeRating, courseHoles, golfCourseName = "", inputMode = "post_round", golfCourseId = null, greenType = "main", initialGreenCenters = {}, pastView = false, roundDate = "", avgDriverYards = null, maxDriverYards = null }: HoleRecorderProps) {
  const betaMode = isBetaMode();
  const router = useRouter();

  // iPhone Safari は電池低下・画面スリープ・アプリ切替でページを破棄する。
  // その際 React state は消えるため、進行中ラウンドを端末に保存し、起動時に
  // 復元して「最初のホールに戻る」事故を防ぐ。サーバー値(initialHoles)へ未同期の
  // 打数/パットを補完し、現在ホール番号も引き継ぐ。過去ラウンド閲覧(pastView)では
  // 復元しない。マージは useState 初期化子で同期的に行い、画面はちらつかせない（D）。
  const [restoredSnapshot] = useState<ActiveRoundSnapshot | null>(() =>
    pastView ? null : readActiveRound(roundId)
  );
  const mergedInitialHoles = mergeRestoredHoles(initialHoles, restoredSnapshot);

  const lastHole = mergedInitialHoles.at(-1);
  const initPhase: Phase =
    mergedInitialHoles.length === 0 ? "par_select" :
    lastHole?.score !== null  ? "par_select" :
    mode === "score"          ? "score_entry" :
                                "shooting";

  const [holes, setHoles]           = useState<Hole[]>(mergedInitialHoles);

  // コース後付け設定 → router.refresh() で新しい par を持つ initialHoles が来たら、
  // 表示中ホールの par をサーバー値へ追従させる。id で対応付け、par 以外は触らない。
  // （initialHoles の参照はサーバー再描画時のみ変わるため、通常操作中は発火しない）
  useEffect(() => {
    setHoles((prev) =>
      prev.map((h) => {
        const fresh = initialHoles.find((ih) => ih.id === h.id);
        return fresh && fresh.par !== h.par ? { ...h, par: fresh.par } : h;
      })
    );
  }, [initialHoles]);
  const [phase, setPhase]           = useState<Phase>(initPhase);
  const [holeMode, setHoleMode]     = useState<"shot" | "score">(mode);
  const [creating, setCreating]     = useState(false);
  const [expandedHole, setExpanded] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; type: "club" | "lie" | "shape" } | null>(null);
  const [confirmGoBack, setConfirmGoBack] = useState(false);
  const [goingBack, setGoingBack]   = useState(false);
  const [penalties, setPenalties]   = useState(0);
  const [roundShotHistory, setRoundShotHistory] = useState<RoundShotEntry[]>([]);
  // 過去ラウンド閲覧 (?view=past) では「お疲れ様」画面をスキップして
  // 直接スコアカード (RoundComplete) を表示する。
  const [roundEndConfirmed, setRoundEndConfirmed] = useState(pastView);
  const [handicapDiff, setHandicapDiff] = useState<number | null>(null);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [confirmEarlyEnd, setConfirmEarlyEnd] = useState(false);
  const [endedEarly, setEndedEarly] = useState(false);
  // 打数を新規入力したホールで、続けて開くパット入力が終わるまで待つ対象のホールID。
  // パット確定 or 入力せず閉じた時点で null に戻し、そこで初めて終了画面へ進める。
  const [puttPromptHoleId, setPuttPromptHoleId] = useState<string | null>(null);
  const [showBetaModal, setShowBetaModal] = useState(false);

  // ── Step 2-1 unified-screen state ───────────────────────────────────
  const [currentHoleNumber, setCurrentHoleNumber] = useState<number>(() =>
    // 復元時はスナップショットの現在ホール番号を優先（続きから表示）。
    restoredSnapshot?.currentHoleNumber ??
    mergedInitialHoles.find((h) => h.score === null)?.hole_number ??
    mergedInitialHoles.at(-1)?.hole_number ??
    startHole
  );
  const [dmStart, setDmStart] = useState<{ lat: number; lng: number } | null>(null);
  const [dmEnd, setDmEnd] = useState<{ lat: number; lng: number } | null>(null);
  const [dmDistance, setDmDistance] = useState<{ yards: number; meters: number } | null>(null);
  const [dmLoading, setDmLoading] = useState<"idle" | "start" | "end">("idle");
  const [shotNextAction, setShotNextAction] = useState<"before" | "after">("before");
  const [confirmingShot, setConfirmingShot] = useState(false);
  const [shotError, setShotError] = useState<string | null>(null);
  const [shotMode, setShotMode] = useState<"idle" | "recording">("idle");
  const [lastShot, setLastShot] = useState<LastShotMemo | null>(null);

  // 直前の1件の取り消し中フラグ（連打ガード）。
  const [undoingShot, setUndoingShot] = useState(false);

  // ── 同伴者の計測（保存なし・計測専用）──────────────────────────────
  // 実機ラウンドの結果、同伴者の飛距離は「その場で口頭で伝える」だけで目的を
  // 果たせると分かったため、DBには一切書かない。round_guests / guest_shots への
  // 読み書きはすべて撤去済みで、この計測はどのテーブルにも触らない
  // ＝オフラインでも完全に動作する。計測ロジック（GPS取得・Haversine距離）は
  // 自分のショットと共通で、「打った後」の後に保存せず全画面表示して終わる。
  const [guestMeasuring, setGuestMeasuring] = useState(false);
  // 測定直後に全画面で見せる結果（同伴者に画面を向けて数字を伝えるためのもの）。
  const [guestResult, setGuestResult] = useState<{ yards: number; meters: number | null } | null>(null);

  // B/C: shotMode を ref に追従させ、idle タイマーや visibilitychange の
  // コールバックから「今計測中か」を最新値で参照できるようにする（クロージャ陳腐化回避）。
  const shotModeRef = useRef<"idle" | "recording">("idle");
  useEffect(() => {
    shotModeRef.current = shotMode;
  }, [shotMode]);

  // 計測途中の地点はホールごとに端末保存するため、タイマーや保存完了後の処理から
  // 「今表示中のホール」を最新値で参照できるようにする（selectHole でも即時更新）。
  const holeNumberRef = useRef(currentHoleNumber);
  useEffect(() => {
    holeNumberRef.current = currentHoleNumber;
  }, [currentHoleNumber]);

  // 自分のショットの始点集め（「打つ前」押下から裏で最大10秒）。プレーを待たせない
  // ため画面はすぐ計測中にし、位置はここに集める。null＝集めていない（確定済みを含む）。
  const startCaptureRef = useRef<StartCapture | null>(null);
  // 確定した始点が「不確か」か。プレー中は何も出さず、「打った後」の保存前にだけ確認する。
  const startUncertainRef = useRef(false);
  // 「打つ前」を押した時刻。直後の「打った後」（押し間違い）を無視するために使う。
  // 復元や「計測を続ける」で再開した計測は対象外なので null。
  const startPressedAtRef = useRef<number | null>(null);
  // 前回の計測の開始地点。端末がこれと同じ座標を返したら古い位置なので、始点に使わない。
  const lastStartRef = useRef<{ lat: number; lng: number } | null>(null);
  // このラウンドで保存済みのショットの開始地点（全ホール分）。保存の直前に照合し、前の
  // 地点が残ったまま保存されるのを防ぐ。取り消し・削除しても、ここからは消さない。
  const savedStartsRef = useRef<Set<string>>(new Set());
  // 端末保存などから復元した計測か（「前の計測の続き」と表示して、新しい計測と区別する）。
  const [resumedMeasure, setResumedMeasure] = useState(false);

  // 「打った後」のホールごとの通し番号。終点待ちの間にキャンセルされたら番号を進め、
  // 待ち終わった側が「自分はもう無効」と分かるようにする（＝保存しない）。
  const endTokensRef = useRef<Record<number, number>>({});
  // 終点待ち〜保存が済むまでのホール番号（この間はライブ計測を張り直さず、計測中にも戻さない）。
  const endingHolesRef = useRef<Set<number>>(new Set());
  // 保存前の確認（始点が不確か・距離が極端）。回答は resolve で handleShotEnd に返す。
  const [saveCheck, setSaveCheck] = useState<SaveCheck | null>(null);
  const saveCheckResolveRef = useRef<((answer: SaveCheckAnswer) => void) | null>(null);
  const unmountedRef = useRef(false);

  // 同伴者の計測のみ：「打つ前」押下後2秒間はGPS精度安定化のために startPosition を
  // 確定させず、2秒後の最新位置を起点にする（自分のショットは上の startCaptureRef）。
  const shotStartGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestShotPositionRef  = useRef<GpsPoint | null>(null);
  const startPositionRef       = useRef<{ lat: number; lng: number } | null>(null);
  const startReadyRef          = useRef<boolean>(false);

  // 計測地点の15分期限（「打つ前」で地点を登録した時刻が起点）。lib/gps の watch
  // タイマーは張り直すたびに15分から数え直すため、ホール切替・再読込・取り消しから
  // 復元した計測はこちらで「最初の登録時刻からの残り時間」を数える。
  const inflightDeadlineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inflightStartedAtRef     = useRef<number | null>(null);

  // キャンセル直後の「元に戻す」用に約10秒だけ手元に残す地点（端末保存からは外してある）。
  const [cancelUndo, setCancelUndo] = useState<{ holeNumber: number; entry: DmInflightEntry } | null>(null);
  const cancelUndoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Per-hole green direction (absolute heading 0-359°). Keyed by hole number;
  // automatically "cleared" on hole switch because the key just isn't present yet
  // for the next hole. Lives in component state only — resets on app reload by design.
  const [greenDirections, setGreenDirections] = useState<Record<number, number>>({});

  // Per-hole green-center coordinates, seeded from any rows that already exist
  // in green_centers for this course + green_type. New registrations from the
  // dialog merge into this map.
  const [greenCenters, setGreenCenters] = useState<Record<number, { lat: number; lng: number }>>(initialGreenCenters);

  // コース後付け設定 → router.refresh() で新しい green_centers を持つ
  // initialGreenCenters が来たら state を同期する（par 再同期と同型）。
  // greenCenters はプレー中にユーザーが編集する一時状態ではない（登録ダイアログは
  // 休眠）ため丸ごと置き換えてよい。initialGreenCenters の参照はサーバー再描画時のみ
  // 変わるため、通常操作中は発火しない。
  useEffect(() => {
    setGreenCenters(initialGreenCenters);
  }, [initialGreenCenters]);

  // 残り距離測定（C8b Min版）。green_centers と現在GPS位置の Haversine 距離。
  // 「打つ前/止まった場所」ペアとは独立した単発GPS取得（手動オンデマンド・電池影響ゼロ）。
  // ホール切替時に破棄して新ホール用に再計測を促す（selectHole 参照）。
  const [remainingDistance, setRemainingDistance] = useState<{
    holeNumber: number;
    yards: number;
    meters: number;
  } | null>(null);
  const [remainingDistanceLoading, setRemainingDistanceLoading] = useState(false);
  const [remainingDistanceError, setRemainingDistanceError] = useState<string | null>(null);

  // Green-center registration dialog + toast
  const [greenDialogOpen, setGreenDialogOpen] = useState(false);
  const [greenDialogStatus, setGreenDialogStatus] = useState<"idle" | "saving" | "error">("idle");
  const [greenDialogError, setGreenDialogError] = useState<string | null>(null);
  const [greenToast, setGreenToast] = useState<{ holeNumber: number } | null>(null);

  // 15分タイムアウト発火時に表示するトースト。3秒で自動消滅。
  const [shotTimeoutToast, setShotTimeoutToast] = useState<string | null>(null);

  // ラウンド中フィードバック：1W記録直後の暫定順位トースト（複数コンペ対応で配列）。5秒で自動消滅。
  const [draconRankToasts, setDraconRankToasts] = useState<string[]>([]);

  // Wind compass visibility — ラウンドごとに毎回OFFから始める（永続化しない）。
  // 方位センサー（deviceorientation・iOSで最大60Hz）は稼働中ずっと電力を消費し、
  // イベント毎の再描画もCPUを使う。以前は localStorage に ON/OFF を永続化していたが、
  // 一度でもONにすると以降すべてのラウンドで最初からセンサーが回り続けてしまい、
  // 18ホールの電池消費に効いていた。見たいときだけボタンでONにする運用にする。
  // OFF中は CompactCompass が useDeviceOrientation(visible) を通じて
  // deviceorientation リスナーを実際に解除する＝センサー停止＆再描画なし。
  const [windVisible, setWindVisible] = useState(false);

  // iPhone Safari は電池低下・画面スリープ・アプリ切替でページを破棄する。
  // その際 React state は消えるため、進行中ラウンドを端末に保存し、起動時に
  // 復元して「最初のホールに戻る」事故を防ぐ。
  // ホール移動／打数・パット入力のたびに holes / currentHoleNumber が変わって発火し、
  // 現在ホール番号・全ホールの打数とパットを丸ごと保存する（A）。
  // 過去閲覧(pastView)と終了確定後(roundEndConfirmed)は保存しない（C と整合）。
  useEffect(() => {
    if (pastView || roundEndConfirmed) return;
    saveActiveRound({
      roundId,
      courseName: golfCourseName,
      date: roundDate,
      currentHoleNumber,
      holes: holes.map((h) => ({
        id: h.id,
        hole_number: h.hole_number,
        score: h.score,
        putts: h.putts,
      })),
      updatedAt: Date.now(),
    });
  }, [holes, currentHoleNumber, roundEndConfirmed, pastView, roundId, golfCourseName, roundDate]);

  const currentHole  = holes.find((h) => h.hole_number === currentHoleNumber) ?? null;
  const holeCardRefs = useRef<Record<number, HTMLDivElement | null>>({});

  // 「次のホール →」用。ScoreTable と同じ周回順（startHole 起点）を再現し、
  // 現在ホールの「次」と「最終ホールか」を求める。最終ホールでは null（ボタン非活性）。
  const playOrder = Array.from({ length: 18 }, (_, i) => ((startHole - 1 + i) % 18) + 1);
  const currentPlayIdx = playOrder.indexOf(currentHoleNumber);
  const nextHoleNum =
    currentPlayIdx === -1 || currentPlayIdx === playOrder.length - 1
      ? null
      : playOrder[currentPlayIdx + 1];

  function scrollToHole(holeNumber: number) {
    const hole = holes.find((h) => h.hole_number === holeNumber);
    if (!hole) return;
    if (hole.score !== null) {
      holeCardRefs.current[holeNumber]?.scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  const completedHoles = holes.filter((h) => h.score !== null);
  const totalScore     = completedHoles.reduce((s, h) => s + (h.score ?? 0), 0);
  const totalPar       = completedHoles.reduce((s, h) => s + h.par, 0);
  const isRoundDone    = holes.length === 18 && holes.every((h) => h.score !== null);
  // 最後に打数が入ったホールのパット入力中は、打数がそろっていても終了画面を出さない。
  // 現在ホール以外のIDが残っていても終了を妨げないよう、現在ホールと一致する時だけ待つ。
  const awaitingPutts  = puttPromptHoleId !== null && puttPromptHoleId === currentHole?.id;
  const isRoundOver    = (isRoundDone && !awaitingPutts) || endedEarly;

  // GPS is released by ShotRecorder unmount.
  // 風コンパスの ON/OFF は localStorage に持たなくなったため（毎ラウンドOFF始まり）、
  // ラウンド終了時のキー削除も不要になった。

  // 「打つ前」を押した位置から現在位置までの直線距離（Haversine公式）。
  // カート経路に依存しない純粋な飛距離測定 — ゴルファーの興奮ポイント
  // （飛距離確認）に直結。watchPosition は handleShotStart で開き、
  // handleShotEnd / handleCancelShot / handleConfirmShot / 15分タイムアウト
  // で閉じる pair-scoped 設計（lib/gps.ts: startShotWatch を参照）。
  // ライブ更新は startShotWatch の onUpdate コールバックから setDmDistance
  // を直接呼ぶので、ここでは setInterval ベースの useEffect は持たない。

  // Component unmount 時に watch と2秒待機タイマーが漏れないよう保険を掛ける。
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      finishStartCapture();
      clearShotStartGraceTimer();
      stopShotWatch();
      // アプリ内の別画面へ移っただけなら保存は裏で続くので、「保存できませんでした」と
      // 出さないよう地点を消す。保存前の確認が開いていたら、保存せずに終える。
      endingHolesRef.current.forEach((n) => clearHoleInflight(roundId, n));
      saveCheckResolveRef.current?.("leave");
      if (cancelUndoTimerRef.current) clearTimeout(cancelUndoTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A: バックグラウンドでページが破棄→再読込されたとき、保存済みの計測途中状態を
  // 復元する。先に別ラウンドのデータと15分を過ぎた地点をまとめて捨て、今表示する
  // ホールに地点が残っていれば計測中の画面に戻す（ホール切替時の復元は selectHole）。
  // 「打った後」を押した後に破棄された計測は再開せず、保存できなかったことだけ知らせる。
  // マウント時に一度だけ実行。
  useEffect(() => {
    const ended = pruneDmInflight(roundId);
    if (ended) {
      lastStartRef.current = ended.start;
      setShotError("前の計測は保存できませんでした");
    }
    restoreInflight(currentHoleNumber);
    // 圏外で保存して未送信のショットも、保存済みの開始地点として照合する。
    getPendingShots()
      .then((shots) => rememberSavedStarts(shots.filter((s) => s.round_id === roundId)))
      .catch(() => { /* 読めなければ、画面にある記録だけで照合する */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    holes.forEach((h) => rememberSavedStarts(h.shots));
  }, [holes]);

  function rememberSavedStarts(shots: Pick<Shot, "start_lat" | "start_lng">[]) {
    for (const s of shots) {
      if (s.start_lat == null || s.start_lng == null) continue;
      savedStartsRef.current.add(positionKey({ lat: s.start_lat, lng: s.start_lng }));
    }
  }

  // C: 画面が再表示されたとき、計測中ならバックグラウンドで止まっている可能性の
  // ある GPS監視を張り直して計測を継続できる状態にする。
  // （画面スリープ防止＝Wake Lock は電池消耗の主因だったため廃止し、画面の消灯は
  // iPhone 本体の自動ロックに任せる。消えても計測地点は端末保存から復元される）
  // ページ自体の再読込は A の復元が担当。ここは「ページは生存しているが
  // バックグラウンドで watch が止まった」取りこぼしを拾う。
  //
  // D（電池対策）: 逆に画面が消えたら、計測中でも watch を明示的に止める。
  // 「打つ前」を押してからボール地点まで歩く1〜3分間はスマホがポケットの中＝
  // 画面OFFだが、そこで高精度 watchPosition が回り続けるのが18ホール完走時の
  // 最大の電池消費源だった（40〜50球で累計40〜150分の連続高精度測位）。
  // 精度への影響はない：保存される飛距離は「確定済みの始点」と
  // 「『打った後』の awaitFixMeasuredAfter（accuracy ≤5m まで待つ独立 watch）」
  // だけで決まり、途中の watch はライブ距離表示専用だから。dmStart / startPositionRef
  // は state と ref に残るので watch を止めても失われない。
  // 自分のショットの始点を集めている間に画面が消えたら、そこまでの位置で打ち切る
  // （再開後の位置は、もう打った場所ではないため使わない）。
  // 同伴者の計測の2秒待機中だけは止めない（始点がまだ確定していないため）。
  // stopShotWatch は15分タイマーも畳むが、復帰時の beginShotWatch が張り直す
  // （＝従来から visible のたびにタイマーは再スタートしていたので挙動は変わらない）。
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      // hidden が届かなかった場合に備え、visible 側でも同じく打ち切る。
      finishStartCapture();
      // 終点待ち・保存前の確認中は、ライブ計測を張り直す必要がない。
      if (endingHolesRef.current.has(holeNumberRef.current)) return;
      if (document.visibilityState === "hidden") {
        if (shotModeRef.current !== "recording") return;
        if (shotStartGraceTimerRef.current !== null) return; // 始点確定待ちは触らない
        if (!startReadyRef.current || !startPositionRef.current) return;
        stopShotWatch();
        return;
      }
      if (document.visibilityState !== "visible") return;
      if (shotModeRef.current !== "recording") return;
      if (!startReadyRef.current || !startPositionRef.current) return;
      // 画面OFFの間に登録から15分を過ぎていたら、張り直さずに計測を破棄する。
      const startedAt = inflightStartedAtRef.current;
      if (startedAt !== null && isInflightExpired(startedAt)) {
        expireShotMeasure();
        return;
      }
      // startShotWatch 内の再入ガードで重複 watch にはならない。
      beginShotWatch();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 始点集め・2秒待機タイマーと関連 ref をまとめて掃除するヘルパー。
  // handleCancelShot / selectHole / unmount / 15分タイムアウト等から呼ぶ。
  // 計測の後始末なので、15分期限タイマーもここで畳む（地点の端末保存は消さない）。
  function clearShotStartGraceTimer() {
    if (startCaptureRef.current) {
      clearTimeout(startCaptureRef.current.timer);
      startCaptureRef.current = null;
    }
    startUncertainRef.current = false;
    startPressedAtRef.current = null;
    if (shotStartGraceTimerRef.current) {
      clearTimeout(shotStartGraceTimerRef.current);
      shotStartGraceTimerRef.current = null;
    }
    latestShotPositionRef.current = null;
    startPositionRef.current = null;
    startReadyRef.current = false;
    clearInflightDeadline();
  }

  // 15分期限タイマーを「登録時刻 startedAt からの残り時間」で張る。
  function armInflightDeadline(startedAt: number) {
    clearInflightDeadline();
    inflightStartedAtRef.current = startedAt;
    const remaining = Math.max(0, startedAt + getShotWatchTimeoutMs() - Date.now());
    inflightDeadlineTimerRef.current = setTimeout(() => {
      inflightDeadlineTimerRef.current = null;
      expireShotMeasure();
    }, remaining);
  }

  function clearInflightDeadline() {
    if (inflightDeadlineTimerRef.current) {
      clearTimeout(inflightDeadlineTimerRef.current);
      inflightDeadlineTimerRef.current = null;
    }
    inflightStartedAtRef.current = null;
  }

  // 15分タイムアウトのトーストを3秒で自動消去。
  useEffect(() => {
    if (!shotTimeoutToast) return;
    const t = setTimeout(() => setShotTimeoutToast(null), 3000);
    return () => clearTimeout(t);
  }, [shotTimeoutToast]);

  // 暫定順位トーストを5秒で自動消去（文言が長めのため少し長く表示）。
  useEffect(() => {
    if (draconRankToasts.length === 0) return;
    const t = setTimeout(() => setDraconRankToasts([]), 5000);
    return () => clearTimeout(t);
  }, [draconRankToasts]);

  // ── Actions ─────────────────────────────────────────────────────────

  async function handleConfirmGreenCenter() {
    if (!currentHole || !golfCourseId || greenDialogStatus === "saving") return;
    // グリーンセンター登録（共有マスタ）はオフラインバッファ対象外。圏外では通信を
    // 投げず（getUser/upsert に到達させず）、登録不可を案内して終わる。
    if (isOffline()) {
      setGreenDialogError("オフラインのため登録できません。電波の良い場所でもう一度お試しください。");
      setGreenDialogStatus("error");
      return;
    }
    setGreenDialogStatus("saving");
    setGreenDialogError(null);
    try {
      // 仕様書 v1.3 章6: グリーンセンター登録は残り距離計算の基準点になるため
      // accuracy ≤ 5m を必須とする（10秒タイムアウト）。
      const fix = await awaitHighAccuracyFix();
      if (!fix) {
        setGreenDialogError("GPS精度が出ませんでした。場所を変えてもう一度お試しください。");
        setGreenDialogStatus("error");
        return;
      }
      const lat = fix.lat;
      const lng = fix.lng;
      const supabase = createClient();
      const { data: { user } } = await supabase.auth.getUser();
      const { error } = await supabase
        .from("green_centers")
        .upsert(
          {
            course_id: golfCourseId,
            hole_number: currentHole.hole_number,
            green_type: greenType,
            latitude: lat,
            longitude: lng,
            registered_by: user?.id ?? null,
            registered_at: new Date().toISOString(),
          },
          { onConflict: "course_id,course_section,hole_number,green_type" },
        );
      if (error) throw error;
      setGreenCenters((prev) => ({
        ...prev,
        [currentHole.hole_number]: { lat, lng },
      }));
      setGreenToast({ holeNumber: currentHole.hole_number });
      setGreenDialogOpen(false);
      setGreenDialogStatus("idle");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "位置情報を取得できませんでした";
      setGreenDialogError(msg);
      setGreenDialogStatus("error");
    }
  }

  // C8b: 「📍 残り距離を計測」ボタンの押下ハンドラ。
  // green_centers に登録済みなら、現在GPS（高精度 ≤5m fix）を取得して
  // Haversine 距離を yards/meters で返す。10秒以内に ≤5m が出なければ
  // null を返して再計測を促す（緑センター登録と同じ精度要件）。
  async function handleMeasureRemainingDistance() {
    if (!currentHole) return;
    const greenCenter = greenCenters[currentHole.hole_number];
    if (!greenCenter) {
      setRemainingDistanceError("このホールはグリーン未登録です");
      return;
    }
    setRemainingDistanceLoading(true);
    setRemainingDistanceError(null);
    try {
      const fix = await awaitHighAccuracyFix();
      if (!fix) {
        setRemainingDistanceError("GPS精度が出ませんでした。場所を変えてもう一度お試しください。");
        return;
      }
      const distM = calculateDistance(
        { latitude: fix.lat, longitude: fix.lng },
        { latitude: greenCenter.lat, longitude: greenCenter.lng },
      );
      setRemainingDistance({
        holeNumber: currentHole.hole_number,
        yards: metersToYards(distM),
        meters: Math.round(distM * 10) / 10,
      });
    } finally {
      setRemainingDistanceLoading(false);
    }
  }

  // C8b: 「🏌️ AIキャディに聞く」ボタンの押下ハンドラ。
  // ラウンド/ホール文脈を query param で AIキャディ画面に渡し、
  // 残り距離が計測済なら distance も自動連携する。未計測ならパラメータ省略
  // → AIキャディ側で手動入力 UI にフォールバック。
  function handleOpenAiCaddie() {
    if (!currentHole) return;
    const params = new URLSearchParams();
    params.set("round", roundId);
    params.set("hole", String(currentHole.hole_number));
    if (remainingDistance?.holeNumber === currentHole.hole_number) {
      params.set("distance", String(remainingDistance.yards));
    }
    router.push(`/ai-caddie?${params.toString()}`);
  }

  // Auto-dismiss the green-center success toast after 3 seconds.
  useEffect(() => {
    if (!greenToast) return;
    const t = setTimeout(() => setGreenToast(null), 3000);
    return () => clearTimeout(t);
  }, [greenToast]);

  function switchHoleMode() {
    const newMode = holeMode === "shot" ? "score" : "shot";
    setHoleMode(newMode);
    if (phase === "shooting" && newMode === "score") setPhase("score_entry");
    else if (phase === "score_entry" && newMode === "shot") setPhase("shooting");
  }

  // hole_number follows the start order: out(1→18) or in(10→18→1→9)
  function nextHoleNumber(currentHoleCount: number) {
    return ((startHole - 1 + currentHoleCount) % 18) + 1;
  }

  // オフラインで新ホールを開始する。既存ホール（同 hole_number）があれば
  // 新UUIDを振らず再利用（unique(round_id,hole_number) 違反回避）。無い時だけ
  // クライアントUUIDで採番してバッファに積み、readback と同形の最小オブジェクトを
  // 楽観追加する（created_at は holes 列に存在しないため積まない）。
  function startHoleOffline(holeNumber: number, par: number) {
    const existing = holes.find((h) => h.hole_number === holeNumber);
    if (!existing) {
      const holeId = crypto.randomUUID();
      void putHole({ id: holeId, round_id: roundId, hole_number: holeNumber, par });
      setHoles((prev) => [
        ...prev,
        { id: holeId, hole_number: holeNumber, par, score: null, putts: null, penalties: 0, fairway_result: null, shots: [] },
      ]);
    }
    setPhase(holeMode === "score" ? "score_entry" : "shooting");
  }

  async function handleStartHole(par: number) {
    setCreating(true);
    const holeNumber = nextHoleNumber(holes.length);
    // 先回り：圏外なら通信せず直接バッファ＋楽観追加。
    if (isOffline()) {
      startHoleOffline(holeNumber, par);
      setCreating(false);
      return;
    }
    const supabase = createClient();
    try {
      const { data, error } = await supabase
        .from("holes")
        .insert({ round_id: roundId, hole_number: holeNumber, par })
        .select("*, shots(*)")
        .single();
      if (!error && data) {
        setHoles((prev) => [...prev, data as Hole]);
        setPhase(holeMode === "score" ? "score_entry" : "shooting");
      } else if (isNetworkFailure(error)) {
        startHoleOffline(holeNumber, par);
      }
    } catch (e) {
      if (isNetworkFailure(e)) {
        startHoleOffline(holeNumber, par);
      } else {
        throw e;
      }
    } finally {
      setCreating(false);
    }
  }

  async function refreshCurrent() {
    if (!currentHole) return;
    const supabase = createClient();
    const { data } = await supabase
      .from("holes").select("*, shots(*)").eq("id", currentHole.id).single();
    if (data) {
      // 論理削除済み（deleted_at 有り）のショットは画面から外す。取り消した1件が
      // 再取得で復活しないようにするため。フィルタはクライアント側で行い、
      // 既存クエリの形（select("*, shots(*)")）は変えない。
      const row = data as Omit<Hole, "shots"> & { shots?: (Shot & { deleted_at?: string | null })[] };
      rememberSavedStarts(row.shots ?? []); // 削除済みのショットも照合には使う
      const alive: Hole = { ...row, shots: (row.shots ?? []).filter((s) => s.deleted_at == null) };
      setHoles((prev) => prev.map((h) => (h.id === alive.id ? alive : h)));
    }
  }

  async function completeHole(putts: number) {
    if (!currentHole) return;
    const holeId = currentHole.id;
    const score = currentHole.shots.length + penalties + putts;
    const penaltiesNow = penalties;
    // (1) 楽観更新 + UI遷移を先に
    const updated = holes.map((h) => h.id === holeId ? { ...h, score, putts, penalties: penaltiesNow } : h);
    setHoles(updated);
    setPenalties(0);
    setPhase("par_select");
    // 先回り：圏外なら通信せず端末バッファへ（total_score は同期時に再計算）。
    if (isOffline()) {
      void putScoreUpdate({ hole_id: holeId, round_id: roundId, score, putts, penalties: penaltiesNow });
      return;
    }
    const supabase = createClient();
    try {
      // (2) オンライン保存
      const { error } = await supabase.from("holes").update({ score, putts, penalties: penaltiesNow }).eq("id", holeId);
      if (error) throw error;
      // (3) 成功時のみ total_score を更新（best-effort）
      try {
        const total = updated.reduce((s, h) => s + (h.score ?? 0), 0);
        await supabase.from("rounds").update({ total_score: total }).eq("id", roundId);
      } catch (e) {
        console.error("[complete-hole] total_score update failed:", e);
      }
    } catch (e) {
      // (4) 圏外なら端末バッファへ（total_score は同期時に再計算）
      if (isNetworkFailure(e)) {
        void putScoreUpdate({ hole_id: holeId, round_id: roundId, score, putts, penalties: penaltiesNow });
      } else {
        console.error("[complete-hole] update failed:", e);
      }
    }
  }

  async function completeHoleByScore(totalScore: number, putts: number) {
    if (!currentHole) return;
    const holeId = currentHole.id;
    // (1) 楽観更新 + UI遷移を先に
    const updated = holes.map((h) => h.id === holeId ? { ...h, score: totalScore, putts, penalties: 0 } : h);
    setHoles(updated);
    setPhase("par_select");
    // 先回り：圏外なら通信せず端末バッファへ（total_score は同期時に再計算）。
    if (isOffline()) {
      void putScoreUpdate({ hole_id: holeId, round_id: roundId, score: totalScore, putts, penalties: 0 });
      return;
    }
    const supabase = createClient();
    try {
      // (2) オンライン保存
      const { error } = await supabase.from("holes").update({ score: totalScore, putts, penalties: 0 }).eq("id", holeId);
      if (error) throw error;
      // (3) 成功時のみ total_score を更新（best-effort）
      try {
        const total = updated.reduce((s, h) => s + (h.score ?? 0), 0);
        await supabase.from("rounds").update({ total_score: total }).eq("id", roundId);
      } catch (e) {
        console.error("[complete-hole-by-score] total_score update failed:", e);
      }
    } catch (e) {
      // (4) 圏外なら端末バッファへ（total_score は同期時に再計算）
      if (isNetworkFailure(e)) {
        void putScoreUpdate({ hole_id: holeId, round_id: roundId, score: totalScore, putts, penalties: 0 });
      } else {
        console.error("[complete-hole-by-score] update failed:", e);
      }
    }
  }

  async function updateClub(shotId: string, club: Club) {
    // 手動で番手を選んだ時点で「自動設定（パー4/5の第1打＝1W）」ではなくなる。
    const applyLocal = () => {
      setHoles((prev) => prev.map((h) => ({
        ...h, shots: h.shots.map((s) => s.id === shotId ? { ...s, club, club_auto_set: false } : s),
      })));
      setLastShot((prev) => (prev && prev.shotId === shotId ? { ...prev, club, clubAutoSet: false } : prev));
      setEditing(null);
    };
    // 先回り：圏外なら通信せず shot 部分更新をバッファへ。1W暫定順位（通信）も呼ばない。
    // オフライン保存した直前のショット（本体がまだ端末バッファにあり未送信）も同様。
    // サーバーに行が無く更新が空振りするため、バッファへ積んで本体の同期後に反映させる
    // （sync.ts は shots 本体 → 部分更新の順で送る）。
    const targetPendingOffline = lastShot?.shotId === shotId && lastShot.pendingOffline;
    if (isOffline() || targetPendingOffline) {
      void putShotUpdate({ id: shotId, club, club_auto_set: false });
      applyLocal();
      return;
    }
    const supabase = createClient();
    const { data, error } = await supabase
      .from("shots")
      .update({ club, club_auto_set: false })
      .eq("id", shotId)
      .select("id");
    if (error) {
      if (isNetworkFailure(error)) {
        // 通信失敗：圏外時と同じく端末バッファへ積み、電波復帰時に同期する。
        void putShotUpdate({ id: shotId, club, club_auto_set: false });
        applyLocal();
      } else {
        console.error("[update-club] update error:", error.message);
        setShotError(`番手の変更に失敗しました：${error.message}`);
      }
      return;
    }
    // RLS で弾かれた／対象が無い場合は error にならず更新0件で返るため、失敗として扱う。
    // 画面の番手は applyLocal 前なので変更前のまま。1W暫定順位も呼ばない。
    if (!data || data.length === 0) {
      console.error("[update-club] update error: 0 rows updated", shotId);
      setShotError("番手の変更に失敗しました：対象のショットが見つからないか、権限がありません");
      return;
    }
    applyLocal();

    // 追加の副作用：1W タグ付け時だけ暫定順位を取得して小トースト表示。
    // 記録（上記 update）の後段で fire-and-forget。記録の成否・UIはブロックしない。
    if (club === "1w") {
      const holeNumber = holes.find((h) => h.shots.some((s) => s.id === shotId))?.hole_number;
      if (holeNumber != null) void notifyDraconRank(holeNumber);
    }
  }

  // ラウンド中フィードバック：1W記録直後に暫定順位 API を叩いて小トースト表示。
  // あらゆる例外・失敗（HTTPエラー / ok:false / items:[]）時は何も表示しない（流れを止めない）。
  async function notifyDraconRank(hole: number) {
    // 先回り：圏外なら API を叩かない（暫定順位トーストは出さない）。
    if (isOffline()) return;
    try {
      const res = await fetch(`/api/compe/in-round?round_id=${roundId}&hole=${hole}`);
      if (!res.ok) return;
      const body = await res.json().catch(() => null);
      if (!body || body.ok !== true || !Array.isArray(body.items) || body.items.length === 0) {
        return;
      }
      const messages = (body.items as {
        eventName: string; holeNumber: number; mode: "dracon" | "reverse";
        rank: number; total: number; gapYards: number;
      }[]).map((item) => {
        const base = `🏁 ${item.eventName} ${item.holeNumber}番：`;
        if (item.mode === "dracon") {
          return item.rank === 1
            ? `${base}暫定1位！（トップ）`
            : `${base}暫定${item.rank}位・トップまであと${item.gapYards}y`;
        }
        return item.rank === 1
          ? `${base}暫定1位！（最短）`
          : `${base}暫定${item.rank}位・最短まであと${item.gapYards}y`;
      });
      setDraconRankToasts(messages);
    } catch {
      // 無表示（記録を止めない）
    }
  }

  async function updateLie(shotId: string, lie: string) {
    // 先回り：圏外なら通信せず shot 部分更新をバッファへ。
    if (isOffline()) {
      void putShotUpdate({ id: shotId, lie_type: lie });
      setHoles((prev) => prev.map((h) => ({
        ...h, shots: h.shots.map((s) => s.id === shotId ? { ...s, lie_type: lie } : s),
      })));
      setEditing(null);
      return;
    }
    const supabase = createClient();
    await supabase.from("shots").update({ lie_type: lie }).eq("id", shotId);
    setHoles((prev) => prev.map((h) => ({
      ...h, shots: h.shots.map((s) => s.id === shotId ? { ...s, lie_type: lie } : s),
    })));
    setEditing(null);
  }

  async function updateBallShape(shotId: string, shape: string) {
    // 先回り：圏外なら通信せず shot 部分更新をバッファへ。
    if (isOffline()) {
      void putShotUpdate({ id: shotId, ball_shape: shape });
      setHoles((prev) => prev.map((h) => ({
        ...h, shots: h.shots.map((s) => s.id === shotId ? { ...s, ball_shape: shape } : s),
      })));
      setEditing(null);
      return;
    }
    const supabase = createClient();
    await supabase.from("shots").update({ ball_shape: shape }).eq("id", shotId);
    setHoles((prev) => prev.map((h) => ({
      ...h, shots: h.shots.map((s) => s.id === shotId ? { ...s, ball_shape: shape } : s),
    })));
    setEditing(null);
  }

  async function updateScore(holeId: string, newScore: number) {
    // (1) 楽観更新を先に
    const updated = holes.map((h) => h.id === holeId ? { ...h, score: newScore } : h);
    setHoles(updated);
    // 先回り：圏外なら通信せず端末バッファへ（total_score は同期時に再計算）。
    if (isOffline()) {
      void putScoreUpdate({ hole_id: holeId, round_id: roundId, score: newScore });
      return;
    }
    const supabase = createClient();
    try {
      // (2) オンライン保存
      const { error } = await supabase.from("holes").update({ score: newScore }).eq("id", holeId);
      if (error) throw error;
      // (3) 成功時のみ total_score を更新（best-effort）
      try {
        const total = updated.reduce((s, h) => s + (h.score ?? 0), 0);
        await supabase.from("rounds").update({ total_score: total }).eq("id", roundId);
      } catch (e) {
        console.error("[update-score] total_score update failed:", e);
      }
    } catch (e) {
      // (4) 圏外なら端末バッファへ（total_score は同期時に再計算）
      if (isNetworkFailure(e)) {
        void putScoreUpdate({ hole_id: holeId, round_id: roundId, score: newScore });
      } else {
        console.error("[update-score] update failed:", e);
      }
    }
  }

  function handleHoleout() {
    setPhase("putt_select");

    // Record last shot's end position + distance in the background
    const lastShot = currentHole?.shots.at(-1);
    if (!lastShot?.start_lat || !lastShot?.start_lng) return;

    const shotId   = lastShot.id;
    const startLat = lastShot.start_lat;
    const startLng = lastShot.start_lng;

    void (async () => {
      const best = await getBestShotPosition();
      if (!best) return;
      const distM = calculateDistance(
        { latitude: startLat, longitude: startLng },
        { latitude: best.lat, longitude: best.lng },
      );
      const payload = {
        end_lat: best.lat,
        end_lng: best.lng,
        distance_meters: distM,
        distance_yards: metersToYards(distM),
      };
      // 先回り：圏外なら通信せず shot 部分更新をバッファへ（GPSは圏外でも動く）。
      if (isOffline()) {
        void putShotUpdate({ id: shotId, ...payload });
        return;
      }
      const supabase = createClient();
      await supabase.from("shots").update(payload).eq("id", shotId);
    })();
  }

  async function goBackToPrevHole() {
    const lastHole = holes.at(-1);
    if (!lastHole) return;
    const holeId = lastHole.id;
    setGoingBack(true);
    // (1) 楽観更新 + UI遷移を先に
    const updatedHoles = holes.map((h) =>
      h.id === holeId ? { ...h, score: null, putts: null } : h
    );
    setHoles(updatedHoles);
    setPenalties(lastHole.penalties ?? 0);
    setConfirmGoBack(false);
    setPhase(holeMode === "score" ? "score_entry" : "putt_select");
    // 先回り：圏外なら通信せず端末バッファへ（total_score は同期時に再計算）。
    if (isOffline()) {
      void putScoreUpdate({ hole_id: holeId, round_id: roundId, score: null, putts: null });
      setGoingBack(false);
      return;
    }
    const supabase = createClient();
    try {
      // (2) オンライン保存
      const { error } = await supabase.from("holes").update({ score: null, putts: null }).eq("id", holeId);
      if (error) throw error;
      // (3) 成功時のみ total_score を更新（best-effort）
      try {
        const total = updatedHoles.reduce((s, h) => s + (h.score ?? 0), 0);
        await supabase.from("rounds").update({ total_score: total }).eq("id", roundId);
      } catch (e) {
        console.error("[go-back] total_score update failed:", e);
      }
    } catch (e) {
      // (4) 圏外なら端末バッファへ（total_score は同期時に再計算）
      if (isNetworkFailure(e)) {
        void putScoreUpdate({ hole_id: holeId, round_id: roundId, score: null, putts: null });
      } else {
        console.error("[go-back] update failed:", e);
      }
    } finally {
      // 圏外で await が失敗してもボタンが固まらないよう必ず解除。
      setGoingBack(false);
    }
  }

  function toggleEdit(id: string, type: "club" | "lie" | "shape") {
    setEditing((prev) =>
      prev?.id === id && prev.type === type ? null : { id, type }
    );
  }

  // ── Render ─────────────────────────────────────────────────────────

  // ── Step 2-1 unified-UI handlers ───────────────────────────────────

  async function ensureHoleExists(n: number) {
    if (holes.some((h) => h.hole_number === n)) return;
    setCreating(true);
    const defaultPar = courseHoles?.find((c) => c.hole_number === n)?.par ?? 4;
    // 先回り：圏外なら通信せずクライアントUUIDで採番してバッファ＋楽観追加。
    // （この関数は currentHoleNumber 変更時に useEffect から自動発火するため、
    //  ガードが無いと機内モードでホール切替するたびに通信＝iOSダイアログを誘発する）
    if (isOffline()) {
      const holeId = crypto.randomUUID();
      void putHole({ id: holeId, round_id: roundId, hole_number: n, par: defaultPar });
      setHoles((prev) => [
        ...prev,
        { id: holeId, hole_number: n, par: defaultPar, score: null, putts: null, penalties: 0, fairway_result: null, shots: [] },
      ]);
      setCreating(false);
      return;
    }
    const supabase = createClient();
    const { data, error } = await supabase
      .from("holes")
      .insert({ round_id: roundId, hole_number: n, par: defaultPar })
      .select("*, shots(*)")
      .single();
    setCreating(false);
    if (!error && data) {
      setHoles((prev) => [...prev, data as Hole]);
    }
  }

  // Auto-create the hole row when the selected hole number changes
  useEffect(() => {
    void ensureHoleExists(currentHoleNumber);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentHoleNumber]);

  function selectHole(n: number) {
    // Collapse the recording panel. 計測中にホールを切り替えても（誤タップ対策で）
    // 地点の端末保存は消さず、watch / 2秒待機タイマーだけ止める。戻ってきたら下の
    // restoreInflight で計測を再開する。始点を集めている途中なら、そこまでの位置で確定する。
    finishStartCapture();
    clearShotStartGraceTimer();
    stopShotWatch();
    discardCancelUndo();
    setDmStart(null);
    setDmEnd(null);
    setDmDistance(null);
    setShotNextAction("before");
    setShotMode("idle");
    setDmLoading("idle");
    setLastShot(null);
    // 同伴者の計測もホール切替で終了（自分の記録と取り違えないため）。
    setGuestMeasuring(false);
    // 残り距離はホール固有なので切替で破棄（新ホール用に再計測を促す）。
    setRemainingDistance(null);
    setRemainingDistanceError(null);
    setRemainingDistanceLoading(false);
    setCurrentHoleNumber(n);
    holeNumberRef.current = n;
    // 切替先のホールがまだ終点待ち・保存中なら、計測中には戻さず処理中の表示にする
    // （終わると handleShotEnd / saveShot が通常の画面に戻す）。
    if (endingHolesRef.current.has(n)) {
      setShotNextAction("after");
      setShotMode("recording");
      setDmLoading("end");
      return;
    }
    // 切替先のホールに15分以内の地点があれば計測中の画面に戻す。
    restoreInflight(n);
  }

  function handleEnterRecordingMode() {
    setGuestMeasuring(false);
    setDmStart(null);
    setDmEnd(null);
    setDmDistance(null);
    setShotNextAction("before");
    setShotError(null);
    setShotMode("recording");
  }

  // 同伴者の計測を開始する。以降の「打つ前」「打った後」は自分のショットと同じ
  // ボタンを使うが、保存はせず GuestResultOverlay に数字を出して終わる。
  function handleStartGuestMeasure() {
    setGuestResult(null);
    setGuestMeasuring(true);
    setDmStart(null);
    setDmEnd(null);
    setDmDistance(null);
    setShotNextAction("before");
    setShotError(null);
    setShotMode("recording");
  }

  function handleCancelShot() {
    // 始点を集めている途中なら、「元に戻す」で再開できるようそこまでの位置で確定しておく。
    finishStartCapture();
    // ペア未完了でキャンセルされたケースに備え watch / 2秒待機タイマーを必ず停止。
    clearShotStartGraceTimer();
    stopShotWatch();
    // 自分の計測で地点を登録済みなら、端末保存からは外しつつ約10秒だけ手元に残し、
    // 「元に戻す」で再開できるようにする（誤タップ対策）。同伴者の計測は保存しないので対象外。
    // 「打った後」の終点待ち中（dmLoading==="end"）のキャンセルは、番号を進めて保存も
    // 取りやめる。この間のキャンセルでは従来どおり「元に戻す」を出さない。
    if (!guestMeasuring) {
      const holeNumber = holeNumberRef.current;
      invalidateShotEnd(holeNumber);
      const entry = getHoleInflight(roundId, holeNumber);
      clearHoleInflight(roundId, holeNumber);
      if (entry && dmLoading !== "end") holdCancelUndo(holeNumber, entry);
    }
    setDmStart(null);
    setDmEnd(null);
    setDmDistance(null);
    setShotNextAction("before");
    setShotMode("idle");
    setDmLoading("idle");
    setGuestMeasuring(false);
  }

  // そのホールで進行中の「打った後」を無効にし、新しい番号を返す。
  function invalidateShotEnd(holeNumber: number): number {
    const next = (endTokensRef.current[holeNumber] ?? 0) + 1;
    endTokensRef.current[holeNumber] = next;
    endingHolesRef.current.delete(holeNumber);
    return next;
  }

  // ── キャンセルの取り消し（約10秒）──────────────────────────────────
  function holdCancelUndo(holeNumber: number, entry: DmInflightEntry) {
    discardCancelUndo();
    setCancelUndo({ holeNumber, entry });
    cancelUndoTimerRef.current = setTimeout(() => {
      cancelUndoTimerRef.current = null;
      setCancelUndo(null);
    }, CANCEL_UNDO_MS);
  }

  // 「元に戻す」を消す（地点は端末保存から既に外してあるので、これで完全に消える）。
  function discardCancelUndo() {
    if (cancelUndoTimerRef.current) {
      clearTimeout(cancelUndoTimerRef.current);
      cancelUndoTimerRef.current = null;
    }
    setCancelUndo(null);
  }

  function handleUndoCancel() {
    const pending = cancelUndo;
    discardCancelUndo();
    if (!pending || pending.holeNumber !== holeNumberRef.current) return;
    if (isInflightExpired(pending.entry.startedAt)) {
      setShotTimeoutToast("15分経過したので計測をリセットしました");
      return;
    }
    saveHoleInflight(roundId, pending.holeNumber, pending.entry);
    restoreInflight(pending.holeNumber);
  }

  // 指定ホールに端末保存した地点（15分以内）があれば、始点確定済みの計測中状態に戻す。
  // 再読込からの復元（マウント時）・ホール切替（selectHole）・キャンセルの取り消しで共通。
  function restoreInflight(holeNumber: number): boolean {
    const inflight = getHoleInflight(roundId, holeNumber);
    if (!inflight || inflight.ending) return false;
    setResumedMeasure(true);
    resumeMeasure(inflight.start, inflight.startedAt, inflight.uncertain === true);
    return true;
  }

  // 登録済みの始点で計測中の画面に戻す（復元と、保存前の確認の「計測を続ける」で共通）。
  function resumeMeasure(
    start: { lat: number; lng: number },
    startedAt: number,
    uncertain: boolean,
  ) {
    // 始点は確定済みなので startReadyRef を立てる。
    startPositionRef.current = start;
    lastStartRef.current = start;
    startReadyRef.current = true;
    startUncertainRef.current = uncertain;
    startPressedAtRef.current = null;
    latestShotPositionRef.current = null;
    setDmStart(start);
    setDmEnd(null);
    setDmDistance({ yards: 0, meters: 0 });
    setShotNextAction("after");
    setShotMode("recording");
    setDmLoading("idle");

    // 15分は最初に地点を登録した時刻から数える（復元のたびに数え直さない）。
    armInflightDeadline(startedAt);
    // 計測を続けられるよう GPS監視を張り直す（二重 watch は startShotWatch 内の再入ガードが防ぐ）。
    beginShotWatch();
  }

  // 15分経過 → 押し忘れと判定して計測を破棄し、そのホールの保存地点も消す。
  // lib/gps の watch タイマー（onTimeout）と、登録時刻起点の期限タイマーの両方から呼ぶ。
  function expireShotMeasure() {
    stopShotWatch();
    clearShotStartGraceTimer();
    clearHoleInflight(roundId, holeNumberRef.current);
    setDmStart(null);
    setDmEnd(null);
    setDmDistance(null);
    setShotNextAction("before");
    setShotMode("idle");
    setDmLoading("idle");
    setGuestMeasuring(false);
    setShotTimeoutToast("15分経過したので計測をリセットしました");
  }

  // pair-scoped watchPosition を標準ハンドラで開く共通処理。
  // 新規計測（handleShotStart）・復元（restoreInflight）・visibilitychange
  // からの再開で同一ロジックを使うために切り出した（挙動は従来の inline と同じ。
  // onTimeout は expireShotMeasure＝計測破棄時にそのホールの保存地点も消す）。
  // startShotWatch 内に再入ガードがあるため、既に watch が走っていれば張り直す。
  function beginShotWatch(): boolean {
    return startShotWatch({
      onUpdate: (p) => {
        latestShotPositionRef.current = p;
        if (!startReadyRef.current) {
          // 始点の確定前：始点の候補として見るだけで距離計算には使わない
          // （同伴者の計測は startCaptureRef が無く、2秒後の最新位置を使うので何もしない）
          handleStartFix(p);
          return;
        }
        const start = startPositionRef.current;
        if (!start) return;
        const distM = calculateDistance(
          { latitude: start.lat, longitude: start.lng },
          { latitude: p.lat, longitude: p.lng },
        );
        setDmDistance({
          yards: metersToYards(distM),
          meters: Math.round(distM * 10) / 10,
        });
      },
      onTimeout: () => {
        // 地点を登録済み（期限タイマーあり）なら、期限は登録時刻起点のタイマーに任せる。
        // watch タイマーは再開のたびに15分から数え直すため。
        if (inflightDeadlineTimerRef.current !== null) return;
        // 期限タイマーが無い計測（同伴者の計測）は従来どおり15分で破棄。
        expireShotMeasure();
      },
    });
  }

  // ── 自分のショットの始点集め（裏で最大10秒）──────────────────────────
  function handleStartFix(p: GpsPoint) {
    const capture = startCaptureRef.current;
    if (!capture) return;
    // 集める時間を過ぎて届いた＝途中で画面が止まっていた。再開後の位置は使わない。
    if (Date.now() > capture.pressedAt + START_CAPTURE_MS) {
      finishStartCapture();
      return;
    }
    // 最初に届く位置は古いことがあるため、誤差が小さくても時間いっぱいまで集める。
    if (!addStartFix(capture, p)) return;
    // 確定前にページが破棄されても復元できるよう、途中の位置も端末に残す。
    const provisional = resolveStart(capture);
    if (provisional) saveStart(capture, provisional.start, provisional.uncertain);
  }

  function saveStart(
    capture: StartCapture,
    start: { lat: number; lng: number },
    uncertain: boolean,
  ) {
    saveHoleInflight(roundId, capture.holeNumber, {
      holeId: capture.holeId,
      start,
      startedAt: capture.pressedAt,
      uncertain,
    });
  }

  // 始点集めを終えて始点を確定する（集めていなければ何もしない）。位置が1つも
  // 無ければ始点なしのまま計測中を続け、「打った後」で知らせる（プレー中は何も表示しない）。
  function finishStartCapture() {
    const capture = startCaptureRef.current;
    if (!capture) return;
    clearTimeout(capture.timer);
    startCaptureRef.current = null;
    const result = resolveStart(capture);
    if (!result) {
      // 始点が無ければライブ距離も出せないので、位置の監視を止めて電池を節約する。
      stopShotWatch();
      return;
    }
    startPositionRef.current = result.start;
    lastStartRef.current = result.start;
    startReadyRef.current = true;
    startUncertainRef.current = result.uncertain;
    setDmStart(result.start);
    // A: 始点確定 → ラウンド・ホールごとに端末へ保存。ページ破棄→再読込や
    // 誤ったホール切替で揮発する始点を、同じホールに戻ったとき復元して計測を再開する。
    saveStart(capture, result.start, result.uncertain);
  }

  // 計測をやめて通常の画面（⛳ 飛距離を測る）に戻す。
  function resetShotPanel() {
    clearShotStartGraceTimer();
    stopShotWatch();
    setDmStart(null);
    setDmEnd(null);
    setDmDistance(null);
    setShotNextAction("before");
    setShotMode("idle");
  }

  async function handleShotStart() {
    if (!guestMeasuring && !currentHole) return;
    clearShotStartGraceTimer();
    clearHoleInflight(roundId, holeNumberRef.current);
    // 新しく「打つ前」を押したら、キャンセルした地点の「元に戻す」は完全に消す。
    discardCancelUndo();
    // 自分のショットは待たせず、すぐ計測中の表示にする（位置は裏で集める）。
    setDmLoading(guestMeasuring ? "start" : "idle");
    setDmStart(null);
    setDmEnd(null);
    setDmDistance({ yards: 0, meters: 0 });
    setShotNextAction("after");
    setResumedMeasure(false);

    if (!guestMeasuring && currentHole) {
      const pressedAt = Date.now();
      startCaptureRef.current = {
        pressedAt,
        holeNumber: currentHole.hole_number,
        holeId: currentHole.id,
        previousStart: lastStartRef.current ?? lastRecordedStart(currentHole.shots),
        last: null,
        first: null,
        best: null,
        stale: null,
        timer: setTimeout(() => finishStartCapture(), START_CAPTURE_MS),
      };
      startPressedAtRef.current = pressedAt;
      // 15分期限は「打つ前」を押した時刻から数える。
      armInflightDeadline(pressedAt);
    }

    // pair-scoped watchPosition を即時起動。OS から fresh fix が届くたびに
    // latestShotPositionRef を更新し、startReadyRef が立っていれば
    // start からの直線距離を再計算して表示を更新する。
    const watchStarted = beginShotWatch();

    if (!watchStarted) {
      // watch 起動失敗（geolocation 利用不可など）→ 計測中断
      clearShotStartGraceTimer();
      setDmDistance(null);
      setShotNextAction("before");
      setShotMode("idle");
      setDmLoading("idle");
      setGuestMeasuring(false);
      setShotTimeoutToast("GPSの取得に失敗しました");
      return;
    }

    // 以下は同伴者の計測のみ（自分のショットの始点は handleStartFix が裏で集める）。
    if (!guestMeasuring) return;

    // 2秒後に最新の watch 位置を startPosition として確定して計測開始
    shotStartGraceTimerRef.current = setTimeout(() => {
      shotStartGraceTimerRef.current = null;
      const latest = latestShotPositionRef.current;
      if (!latest) {
        // 2秒以内に1度も watch 更新が来なかった → GPS失敗扱い
        stopShotWatch();
        setDmDistance(null);
        setShotNextAction("before");
        setShotMode("idle");
        setDmLoading("idle");
        setGuestMeasuring(false);
        setShotTimeoutToast("GPSの取得に失敗しました");
        return;
      }
      const start = { lat: latest.lat, lng: latest.lng };
      startPositionRef.current = start;
      startReadyRef.current = true;
      setDmStart(start);
      setDmLoading("idle");
      // 同伴者の計測中は端末に保存しない：復元後は「同伴者の計測中」という文脈が
      // 失われ、続きの「打った後」が自分のショットとして保存されてしまうため。
      // （同伴者の計測は保存が目的ではないので、途中で消えても実害はない）
    }, 2000);
  }

  async function handleShotEnd() {
    // 自分のショット：「打つ前」の直後に続けて押された分は無視して、計測を続ける。
    if (!guestMeasuring && isEndTooSoon(startPressedAtRef.current, Date.now())) return;
    // 2秒待機中に呼ばれたケース（UI上はボタン無効化されているが念のため）：
    // startPosition 未確定なのでペアは無効として扱う。
    if (shotStartGraceTimerRef.current !== null) {
      clearShotStartGraceTimer();
      stopShotWatch();
      setDmStart(null);
      setDmEnd(null);
      setDmDistance(null);
      setShotNextAction("before");
      setShotMode("idle");
      setDmLoading("idle");
      setGuestMeasuring(false);
      setShotTimeoutToast("計測時間が短すぎます。もう一度「打つ前」を押してください");
      return;
    }
    // 自分のショットで始点を集めている途中なら、そこまでの位置で確定する。
    // （確定直後は state がまだ古いので、始点は ref から読む）
    finishStartCapture();
    const start = guestMeasuring ? dmStart : startPositionRef.current;
    if (!start) {
      if (guestMeasuring) return;
      // 始点が1つも取れなかった → 保存せずに知らせる。
      clearHoleInflight(roundId, holeNumberRef.current);
      resetShotPanel();
      setShotError("開始地点を記録できませんでした");
      return;
    }
    const uncertain = !guestMeasuring && startUncertainRef.current;
    // 終点の確定を待つ間（最大10秒）にホールを切り替えられても、この計測の
    // 後始末は計測したホールに対して行う。
    const holeNumber = holeNumberRef.current;
    const pressedAt = Date.now();
    // 「計測を続ける」で15分期限を引き継ぐため、期限を畳む前に登録時刻を控える。
    const startedAt = inflightStartedAtRef.current;
    const token = guestMeasuring ? null : invalidateShotEnd(holeNumber);
    if (token !== null) {
      endingHolesRef.current.add(holeNumber);
      // ここから先でページが破棄されても、終えた計測を「計測中」として再開させない。
      setHoleInflightEnding(roundId, holeNumber, true);
    }
    // 待っている間に、このホールでキャンセルされたか。同伴者の計測は対象外（従来どおり）。
    const isCancelled = () => token !== null && endTokensRef.current[holeNumber] !== token;
    setDmLoading("end");
    try {
      // ライブ計測終了 → watch を停止して電池を節約。終点待ちの間に15分期限で
      // 計測が破棄されないよう、期限タイマーも畳む（地点の端末保存は確定まで残す）。
      stopShotWatch();
      clearInflightDeadline();
      // 仕様書 v1.3 章6: 飛距離測定の終点は accuracy ≤ 5m を確定条件にする。
      // 10秒待っても達しなければショットペアを破棄して再計測を促す。
      // 自分のショットは、さらに「打った後」を押した後に測られた位置だけを使う。
      const fix = guestMeasuring
        ? await awaitHighAccuracyFix()
        : await awaitFixMeasuredAfter(pressedAt);
      // キャンセル済みなら保存しない。画面の後始末はキャンセル側で済んでいる。
      if (isCancelled()) return;
      if (!fix) {
        // ペア破棄 → 保存済み始点も消す（復帰で陳腐な計測を復元しないため）。
        clearHoleInflight(roundId, holeNumber);
        // 待っている間に別ホールへ切り替えていたら、そちらの表示（復元した計測など）は触らない。
        if (holeNumberRef.current !== holeNumber) return;
        setDmStart(null);
        setDmEnd(null);
        setDmDistance(null);
        setShotNextAction("before");
        setShotMode("idle");
        setGuestMeasuring(false);
        setShotTimeoutToast("GPS精度が出ませんでした。数歩動いてからもう一度『打つ前』を押してください");
        return;
      }
      const end = { lat: fix.lat, lng: fix.lng };
      const distM = calculateDistance(
        { latitude: start.lat, longitude: start.lng },
        { latitude: end.lat, longitude: end.lng },
      );
      const dist = { yards: metersToYards(distM), meters: Math.round(distM * 10) / 10 };
      setDmEnd(end);
      setDmDistance(dist);

      // 同伴者の計測：DBには一切書かず、数字だけ全画面で見せて終わる。
      // 待っている間に別ホールへ切り替えていたら（同伴者の計測は切替で終了済み）何もしない。
      if (guestMeasuring) {
        if (holeNumberRef.current === holeNumber) finishGuestMeasure(dist);
        return;
      }

      // 自分のショット：ここで shots への保存まで完了させる。
      // 「このショットを記録する」ボタンは廃止した（距離が出た時点で作業完了と
      // 錯覚して押し忘れる事故が実機ラウンドで発生したため）。やり直したい場合は
      // 保存後に出る「直前の記録を取り消す」から論理削除できる。
      //
      // 例外として、始点が不確かなとき・保存済みショットの始点と同じとき（全番手）と、
      // 自動で1Wになる第1打が短すぎる・長すぎるときだけ、保存の直前に確認する。
      // 複数に当たっても確認は1回で済ませる。
      const reused = savedStartsRef.current.has(positionKey(start));
      const shotNumber = (currentHole?.shots.length ?? 0) + 1;
      const isAutoDriver =
        !!currentHole && shouldAutoSetDriver(shotNumber, currentHole, courseHoles);
      const range: SaveCheck["range"] =
        !isAutoDriver ? null
        : dist.yards < DRIVER_CHECK_MIN_YARDS ? "short"
        : dist.yards > DRIVER_CHECK_MAX_YARDS ? "long"
        : null;
      if (uncertain || reused || range) {
        const answer = await new Promise<SaveCheckAnswer>((resolve) => {
          if (unmountedRef.current) {
            resolve("leave");
            return;
          }
          saveCheckResolveRef.current = resolve;
          setSaveCheck({
            uncertain, reused, range, holeNumber, shotNumber,
            yards: dist.yards, meters: dist.meters, resolve,
          });
        });
        saveCheckResolveRef.current = null;
        // 別画面へ移っていて確認できない：保存せず、次に開いたときに知らせる印だけ残す。
        if (answer === "leave") {
          if (currentHole) {
            saveHoleInflight(roundId, holeNumber, {
              holeId: currentHole.id, start, startedAt: startedAt ?? pressedAt, uncertain, ending: true,
            });
          }
          return;
        }
        setSaveCheck(null);
        if (answer === "continue") {
          setHoleInflightEnding(roundId, holeNumber, false);
          // 別ホールへ切り替え済みなら触らない（始点は端末に残り、戻ると復元される）。
          if (holeNumberRef.current !== holeNumber) return;
          if (startedAt === null || isInflightExpired(startedAt)) expireShotMeasure();
          else resumeMeasure(start, startedAt, uncertain);
          return;
        }
        if (answer === "discard") {
          clearHoleInflight(roundId, holeNumber);
          if (holeNumberRef.current === holeNumber) resetShotPanel();
          return;
        }
      }
      await saveShot(start, end, dist);
    } finally {
      if (token === null) {
        setDmLoading("idle");
      } else if (!isCancelled()) {
        endingHolesRef.current.delete(holeNumber);
        // 別ホールへ切り替え済みなら、そちらで始めた計測の表示は触らない。
        if (holeNumberRef.current === holeNumber) setDmLoading("idle");
      }
    }
  }

  // ── 同伴者の計測：結果表示（保存なし）────────────────────────────────
  // どのテーブルにも書かないため、オフラインでも挙動は完全に同じ。
  // 通常モードへは GuestResultOverlay を閉じた時点で戻る。
  function finishGuestMeasure(dist: { yards: number; meters: number }) {
    setGuestResult({ yards: dist.yards, meters: dist.meters });
    // 自分のショットと同じ後始末（watch 停止・計測状態のリセット）。
    // lastShot（＝自分の「直前のショット」表示）は触らない。
    // 同伴者の計測は地点を端末保存しないので、保存の後始末は不要。
    clearShotStartGraceTimer();
    stopShotWatch();
    setDmStart(null);
    setDmEnd(null);
    setDmDistance(null);
    setShotNextAction("before");
    setShotMode("idle");
  }

  // 同伴者の計測を中断（保存も表示もせず通常モードへ戻る）。
  function handleCancelGuestMeasure() {
    handleCancelShot();
    setGuestResult(null);
  }

  // ── 自分のショットの保存 ──────────────────────────────────────────────
  //
  // 「打った後」の直後に自動で呼ばれる（＝記録ボタンは無い）。保存先・保存内容・
  // オフライン時の退避先は従来の「このショットを記録する」と完全に同じで、
  // 呼び出しのきっかけだけがボタン押下から自動実行に変わっている。
  // 引数で start/end/distance を受け取るのは、直前の setState がまだ反映されて
  // いない同一ハンドラ内から呼ばれるため（state 経由だと null を読む）。
  async function saveShot(
    start: { lat: number; lng: number },
    end: { lat: number; lng: number },
    dist: { yards: number; meters: number },
  ) {
    if (!currentHole || confirmingShot) return;
    const holeId = currentHole.id;
    // id を端末側で先に決める。オンライン INSERT にもオフラインバッファにも
    // 同じ id を渡すことで、どちらの経路でも「直前の1件」を取り消せる。
    const shotId = crypto.randomUUID();
    const shotNumber = currentHole.shots.length + 1;
    // パー4・パー5の第1打は自動で1W（ドライバー）として保存する（判定は shouldAutoSetDriver）。
    const clubAutoSet = shouldAutoSetDriver(shotNumber, currentHole, courseHoles);
    const autoClub: string | null = clubAutoSet ? "1w" : null;
    const snapshot: LastShotMemo = {
      holeNumber: currentHole.hole_number,
      shotNumber,
      distanceYards: dist.yards,
      distanceMeters: dist.meters,
      shotId,
      holeId,
      club: autoClub,
      clubAutoSet,
      pendingOffline: false,
    };
    // Eagerly show the feedback panel; idle reset is guaranteed by the finally below.
    setConfirmingShot(true);
    setLastShot(snapshot);
    setShotError(null);

    let insertOk = false;
    let insertErrMsg: string | null = null;
    try {
      // 先回り：圏外なら通信せず、パネルを2秒だけ表示してから finally のオフライン
      // 分岐（端末バッファ退避）へ流す。insertErrMsg を圏外印にすると
      // isNetworkFailure(insertErrMsg) が true になり既存のバッファ処理を再利用できる。
      if (isOffline()) {
        await new Promise<void>((r) => setTimeout(r, 2000));
        insertErrMsg = "offline";
      } else {
        const supabase = createClient();
        // Run INSERT and the 2-second display timer in parallel so the panel is
        // always visible for ≥2s — even if INSERT is faster or fails immediately.
        const [insertResult] = await Promise.all([
          supabase.from("shots").insert({
            id: shotId,
            hole_id: holeId,
            round_id: roundId,
            shot_number: snapshot.shotNumber,
            start_lat: start.lat,
            start_lng: start.lng,
            end_lat: end.lat,
            end_lng: end.lng,
            distance_meters: dist.meters,
            distance_yards: dist.yards,
            club_input_at: inputMode === "realtime" ? "当日" : "事後",
            club: autoClub,
            club_auto_set: clubAutoSet,
          }).then((result) => {
            // 保存できたらすぐ地点を消す（表示の2秒の間にページが破棄されても、
            // 「保存できませんでした」と誤って知らせないため）。
            if (!result.error) clearHoleInflight(roundId, snapshot.holeNumber);
            return result;
          }),
          new Promise<void>((r) => setTimeout(r, 2000)),
        ]);
        if (insertResult.error) {
          console.error("[save-shot] insert error:", insertResult.error.message);
          insertErrMsg = insertResult.error.message;
        } else {
          insertOk = true;
        }
      }
    } catch (e) {
      console.error("[save-shot] unexpected error:", e);
      insertErrMsg = e instanceof Error ? e.message : String(e);
    } finally {
      // Refresh in the background only when the INSERT succeeded.
      if (insertOk) {
        rememberSavedStarts([{ start_lat: start.lat, start_lng: start.lng }]);
        void refreshCurrent();
      } else if (isNetworkFailure(insertErrMsg)) {
        // 圏外：端末バッファに積み、楽観的にローカル state を更新する。READ
        // （refreshCurrent）はスキップ。電波が戻ると OfflineSync が自動同期する。
        void putShot({
          id: shotId,
          hole_id: holeId,
          round_id: roundId,
          shot_number: snapshot.shotNumber,
          start_lat: start.lat,
          start_lng: start.lng,
          end_lat: end.lat,
          end_lng: end.lng,
          distance_meters: dist.meters,
          distance_yards: dist.yards,
          club_input_at: inputMode === "realtime" ? "当日" : "事後",
          club: autoClub,
          club_auto_set: clubAutoSet,
          created_at: new Date().toISOString(),
        });
        setHoles((prev) =>
          prev.map((h) =>
            h.id === holeId
              ? {
                  ...h,
                  shots: [
                    ...h.shots,
                    {
                      id: shotId,
                      shot_number: snapshot.shotNumber,
                      club: autoClub,
                      club_auto_set: clubAutoSet,
                      distance_yards: dist.yards,
                      lie_type: null,
                      ball_shape: null,
                      ball_direction: null,
                      start_lat: start.lat,
                      start_lng: start.lng,
                    },
                  ],
                }
              : h,
          ),
        );
        // 「直前のショット」は維持しつつ、取り消し方が変わる（未送信＝バッファから
        // 取り下げる）ことを pendingOffline で示す。
        setLastShot({ ...snapshot, pendingOffline: true });
        setShotTimeoutToast("オフライン保存しました（電波が戻ると自動で同期）");
      } else {
        // Don't surface a phantom "直前のショット" if the write failed.
        setLastShot(null);
        setShotError(insertErrMsg ? `保存に失敗しました：${insertErrMsg}` : "保存に失敗しました");
      }
      // 計測完了（成功・失敗いずれも）→ 計測したホールの保存済み始点を消す。
      clearHoleInflight(roundId, snapshot.holeNumber);
      setConfirmingShot(false);
      // ALWAYS unwind to idle so the user is never stuck on the panel.
      // 念のため watch / 2秒待機 ref を再度クリア（handleShotEnd で既に止めているはず）。
      // 保存待ちの間に別ホールへ切り替えていたら、そちらの表示（復元した計測など）は触らない。
      if (holeNumberRef.current === snapshot.holeNumber) {
        clearShotStartGraceTimer();
        stopShotWatch();
        setDmStart(null);
        setDmEnd(null);
        setDmDistance(null);
        setShotNextAction("before");
        setShotMode("idle");
      }
    }
  }

  // ── 直前の1件の取り消し ─────────────────────────────────────────────
  //
  // 「打った後」で即保存になったぶん、押し間違い・誤計測をその場で戻せる導線を
  // 残す。対象は lastShot が指す1件のみ。
  //   - サーバー保存済み → deleted_at を立てる論理削除（物理 DELETE はしない）
  //   - オフライン保存（未送信）→ 端末バッファから取り下げる。サーバーには
  //     まだ1行も無いので、ここで消さないと電波復帰時に同期されてしまう。
  async function handleUndoLastShot() {
    if (!lastShot || undoingShot) return;
    const target = lastShot;
    setUndoingShot(true);
    setShotError(null);
    try {
      if (target.pendingOffline) {
        await deletePendingShot(target.shotId);
        // 「1W（自動）▸変更」で積んだ番手の変更も一緒に取り下げる（本体が無いと永久に再送待ちになる）。
        await deletePendingShotUpdate(target.shotId);
      } else {
        if (isOffline()) {
          setShotError("オフラインでは取り消せません。電波が戻ってからやり直してください");
          return;
        }
        const supabase = createClient();
        const { error } = await supabase
          .from("shots")
          .update({ deleted_at: new Date().toISOString() })
          .eq("id", target.shotId);
        if (error) {
          console.error("[undo-shot] soft delete error:", error.message);
          setShotError(isNetworkFailure(error)
            ? "通信できないため取り消せませんでした。電波が戻ってからやり直してください"
            : `取り消しに失敗しました：${error.message}`);
          return;
        }
      }
      // 画面上も1打減らす（次のショットの shot_number がずれないようにする）。
      setHoles((prev) =>
        prev.map((h) =>
          h.id === target.holeId
            ? { ...h, shots: h.shots.filter((s) => s.id !== target.shotId) }
            : h,
        ),
      );
      setLastShot(null);
      setShotTimeoutToast("直前の記録を取り消しました");
    } catch (e) {
      console.error("[undo-shot] unexpected error:", e);
      setShotError(isNetworkFailure(e)
        ? "通信できないため取り消せませんでした。電波が戻ってからやり直してください"
        : "取り消しに失敗しました");
    } finally {
      setUndoingShot(false);
    }
  }

  async function updateHolePar(par: number) {
    if (!currentHole) return;
    const holeId = currentHole.id;
    // 先回り：圏外なら通信せず端末バッファへ（par も holes 行の更新なので score 更新と同経路）。
    if (isOffline()) {
      setHoles((prev) => prev.map((h) => (h.id === holeId ? { ...h, par } : h)));
      void putScoreUpdate({ hole_id: holeId, round_id: roundId, par });
      return;
    }
    const supabase = createClient();
    await supabase.from("holes").update({ par }).eq("id", holeId);
    setHoles((prev) => prev.map((h) => (h.id === holeId ? { ...h, par } : h)));
  }

  async function updateHoleScoreUnified(score: number | null) {
    if (!currentHole) return;
    const holeId = currentHole.id;
    // (1) 楽観更新を先に
    const updated = holes.map((h) => (h.id === holeId ? { ...h, score } : h));
    setHoles(updated);
    // 先回り：圏外なら通信せず端末バッファへ（total_score は同期時に再計算）。
    if (isOffline()) {
      void putScoreUpdate({ hole_id: holeId, round_id: roundId, score });
      return;
    }
    const supabase = createClient();
    try {
      // (2) オンライン保存
      const { error } = await supabase.from("holes").update({ score }).eq("id", holeId);
      if (error) throw error;
      // (3) 成功時のみ total_score を更新（best-effort）
      try {
        const total = updated.reduce((s, h) => s + (h.score ?? 0), 0);
        await supabase.from("rounds").update({ total_score: total }).eq("id", roundId);
      } catch (e) {
        console.error("[update-hole-score] total_score update failed:", e);
      }
    } catch (e) {
      // (4) 圏外なら端末バッファへ（total_score は同期時に再計算）
      if (isNetworkFailure(e)) {
        void putScoreUpdate({ hole_id: holeId, round_id: roundId, score });
      } else {
        console.error("[update-hole-score] update failed:", e);
      }
    }
  }

  // 打数キーパッドの確定。未入力だった打数を新規に入れ、パットも未入力なら
  // 続けてパット入力を開く（打数の修正時は開かない）。setHoles と同じ操作内で
  // 待ち状態を立てるので、最終ホールでも終了画面が先に出ることはない。
  function handleScoreEntered(score: number) {
    if (!currentHole) return;
    if (currentHole.score === null && currentHole.putts === null) {
      setPuttPromptHoleId(currentHole.id);
    }
    void updateHoleScoreUnified(score);
  }

  async function updateHolePutts(putts: number | null) {
    if (!currentHole) return;
    const holeId = currentHole.id;
    // (1) 楽観更新を先に
    setHoles((prev) => prev.map((h) => (h.id === holeId ? { ...h, putts } : h)));
    // 先回り：圏外なら通信せず端末バッファへ。
    if (isOffline()) {
      void putScoreUpdate({ hole_id: holeId, round_id: roundId, putts });
      return;
    }
    const supabase = createClient();
    try {
      // (2) オンライン保存（元々 rounds.total_score は更新しない）
      const { error } = await supabase.from("holes").update({ putts }).eq("id", holeId);
      if (error) throw error;
    } catch (e) {
      // (4) 圏外なら端末バッファへ
      if (isNetworkFailure(e)) {
        void putScoreUpdate({ hole_id: holeId, round_id: roundId, putts });
      } else {
        console.error("[update-hole-putts] update failed:", e);
      }
    }
  }

  // par4以上のホールのみ対象。同じボタンを再タップすると未入力(null)に戻す。
  // updateHolePutts/updateHoleParと同じ保存経路（オフライン判定＋端末バッファ）に揃える。
  async function updateHoleFairway(value: FairwayResult) {
    if (!currentHole) return;
    const holeId = currentHole.id;
    const next = currentHole.fairway_result === value ? null : value;
    // (1) 楽観更新を先に
    setHoles((prev) => prev.map((h) => (h.id === holeId ? { ...h, fairway_result: next } : h)));
    // 先回り：圏外なら通信せず端末バッファへ。
    if (isOffline()) {
      void putScoreUpdate({ hole_id: holeId, round_id: roundId, fairway_result: next });
      return;
    }
    const supabase = createClient();
    try {
      // (2) オンライン保存
      const { error } = await supabase.from("holes").update({ fairway_result: next }).eq("id", holeId);
      if (error) throw error;
    } catch (e) {
      // (4) 圏外なら端末バッファへ
      if (isNetworkFailure(e)) {
        void putScoreUpdate({ hole_id: holeId, round_id: roundId, fairway_result: next });
      } else {
        console.error("[update-hole-fairway] update failed:", e);
      }
    }
  }

  async function handleRoundEndConfirm() {
    setConfirmLoading(true);
    // Handicap differential only meaningful for full 18H rounds.
    let diff: number | null = null;
    if (
      completedHoles.length === 18 &&
      courseRating != null && slopeRating != null && slopeRating !== 0
    ) {
      diff = Math.round(((totalScore - courseRating) * 113 / slopeRating) * 10) / 10;
    }
    // 先回り：圏外なら通信せず端末バッファへ（handicap_differential を同期時に rounds へ）。
    // 端末バッファへの書き込みは await する（結果画面の「スコアフォトを作る」が
    // 未送信の有無を調べるため、書き込み完了前に判定させない）。
    if (isOffline()) {
      await putRoundUpdate({ round_id: roundId, handicap_differential: diff });
    } else {
      const supabase = createClient();
      // 保存に失敗したら端末バッファへ回し、オンライン復帰時に再送する
      // （失敗を握りつぶさず「未送信あり」として扱う）。
      try {
        const { error } = await supabase.from("rounds").update({ handicap_differential: diff }).eq("id", roundId);
        if (error) {
          console.error("[round-end-confirm] update failed:", error);
          await putRoundUpdate({ round_id: roundId, handicap_differential: diff });
        }
      } catch (e) {
        console.error("[round-end-confirm] update threw:", e);
        await putRoundUpdate({ round_id: roundId, handicap_differential: diff });
      }
    }

    stopGpsTracking();
    // ラウンドを正常に終了／保存できた → 端末スナップショットを破棄（C）。
    // 以後ホームを開いても自動復帰しない。
    clearActiveRound();
    // 計測途中の地点もラウンド全体（全ホール分）を消す。
    clearDmInflight();

    setHandicapDiff(diff);
    setConfirmLoading(false);
    setRoundEndConfirmed(true);
    if (!isRoundDone) setEndedEarly(true);
    // 現在の全機能を無料で提供しているため、ラウンド終了時の決済案内は出さない。
    if (betaMode) {
      setShowBetaModal(true);
    }
  }

  // 過去ラウンド閲覧時のスコア修正（pastView && mode==="score" のみ有効）
  async function handleUpdateHole(holeId: string, update: Partial<Hole>) {
    const supabase = createClient();
    await supabase.from("holes").update(update).eq("id", holeId);
    const updated = holes.map((h) => (h.id === holeId ? { ...h, ...update } : h));
    setHoles(updated);
    if ("score" in update) {
      const total = updated.reduce((s, h) => s + (h.score ?? 0), 0);
      await supabase.from("rounds").update({ total_score: total }).eq("id", roundId);
    }
  }

  if (isRoundOver && !roundEndConfirmed) {
    return <RoundEndScreen onConfirm={handleRoundEndConfirm} confirming={confirmLoading} />;
  }
  if (isRoundOver) {
    return (
      <>
        <RoundComplete
          roundId={roundId}
          holes={holes}
          totalScore={totalScore}
          totalPar={totalPar}
          mode={mode}
          handicapDiff={handicapDiff}
          pastView={pastView}
          onUpdateHole={handleUpdateHole}
          avgDriverYards={avgDriverYards}
          maxDriverYards={maxDriverYards}
        />
        {betaMode && showBetaModal && (
          <BetaCompleteModal onClose={() => setShowBetaModal(false)} />
        )}
      </>
    );
  }

  const totalDiff = totalScore - totalPar;

  return (
    // 最下部（残り距離カード等）が固定ナビバー＋iOSセーフエリアに被って見切れない
    // よう、下余白をナビ高さ(8rem)＋env(safe-area-inset-bottom)分まで確保する。
    // calc() は +/- の前後に空白必須。Tailwind arbitrary value では _ が空白へ変換される
    // （空白無し "...)+8rem" は無効CSSとして宣言ごと破棄され、padding が効かない）。
    <div className="space-y-2 pb-[calc(env(safe-area-inset-bottom)_+_8rem)]">
      {/* 同伴者の計測中バナー — 画面最上部に常に出す。
          自分の記録と取り違えると統計が汚れるため、モードに入っている間は
          「保存されない計測である」ことを明示し、いつでも中断できるようにする。 */}
      {guestMeasuring && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl
                     bg-sky-600 text-white shadow-md"
        >
          <span className="font-bold text-base leading-tight">
            👥 同伴者の計測中<span className="block text-xs font-normal opacity-90">記録は保存されません</span>
          </span>
          <button
            onClick={handleCancelGuestMeasure}
            className="flex-shrink-0 px-3 py-1.5 rounded-lg bg-white/20 hover:bg-white/30
                       active:bg-white/40 text-sm font-bold transition-colors active:scale-95"
          >
            中断する
          </button>
        </div>
      )}

      {/* Header — live running score · GPS strength.
          コース名は上位ページ (round/[id]/page.tsx) のヘッダーで表示済みのため
          ここでは重複表示しない（縦スペース節約 / 認知負荷低減）。
          ライブ途中経過スコアと GPS ステータスは残す。 */}
      <div className="flex items-center justify-between gap-2 px-1">
        <div className="min-w-0 flex-1">
          {completedHoles.length > 0 && (
            <p className="text-lg font-normal text-green-500 tabular-nums">
              {completedHoles.length}H {totalScore}
              {totalDiff !== 0 && (
                <span className="ml-0.5">({totalDiff > 0 ? "+" : ""}{totalDiff})</span>
              )}
            </p>
          )}
        </div>
        <GpsIndicator />
      </div>

      {/* 4-row score table: H / P / 打 / パ + end-round at far right */}
      <ScoreTable
        holes={holes}
        startHole={startHole}
        courseHoles={courseHoles}
        currentHoleNumber={currentHoleNumber}
        onSelectHole={selectHole}
        onEndRound={() => setConfirmEarlyEnd(true)}
      />

      {/* Compact score entry: パー / 打数 / パット
          目線の流れ（見る→入力する→状況確認→打つ準備）に合わせ、
          スコア表の直下に配置（コンパス・飛距離測定より上）。 */}
      <CompactScoreEntry
        par={currentHole?.par ?? null}
        score={currentHole?.score ?? null}
        putts={currentHole?.putts ?? null}
        fairwayResult={currentHole?.fairway_result ?? null}
        onParChange={updateHolePar}
        onScoreChange={handleScoreEntered}
        onPuttsChange={updateHolePutts}
        onFairwayChange={updateHoleFairway}
        autoOpenPutts={awaitingPutts}
        onPuttsKeypadClosed={() => setPuttPromptHoleId(null)}
      />

      {/* Compact wind compass — half-height. Always rendered so the green-direction
          control is reachable even when wind data is unavailable.
          「次のホール →」は上段右（残り距離の真上）に配置。次ホール移動は表タップと
          同じ selectHole を流用、最終ホールでは非活性。 */}
      <CompactCompass
        windDirection={windDirection ?? null}
        windSpeed={windSpeed ?? null}
        visible={windVisible}
        onToggle={() => setWindVisible((v) => !v)}
        onNextHole={() => { if (nextHoleNum != null) selectHole(nextHoleNum); }}
        nextHoleDisabled={nextHoleNum == null}
        greenDirection={greenDirections[currentHoleNumber] ?? null}
        onSetGreenDirection={(deg) =>
          setGreenDirections((prev) => ({ ...prev, [currentHoleNumber]: deg }))
        }
        greenCenter={greenCenters[currentHoleNumber] ?? null}
      />


      {/* Shot recording — toggleable. Idle: single ⛳ entry button.
          Recording: 打つ前 → 止まった場所 → confirm/cancel flow. */}
      {shotMode === "idle" ? (
        <>
          <IdleShotSection
            disabled={!currentHole || creating}
            onStart={handleEnterRecordingMode}
            lastShot={lastShot}
            error={shotError}
            onUndoLastShot={handleUndoLastShot}
            undoing={undoingShot}
            onChangeClub={(club) => { if (lastShot) void updateClub(lastShot.shotId, club); }}
            cancelUndo={cancelUndo?.holeNumber === currentHoleNumber}
            onUndoCancel={handleUndoCancel}
          />
          {/* 同伴者を測る — 保存なしの計測専用モードに入る。
              DBには一切書かないのでオフラインでもそのまま使える。 */}
          <button
            onClick={handleStartGuestMeasure}
            disabled={dmLoading !== "idle"}
            className="w-full py-3 rounded-2xl bg-white border-2 border-sky-500 text-sky-700
                       font-bold text-base transition-colors hover:bg-sky-50 active:bg-sky-100
                       active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            👥 同伴者を測る（記録は残りません）
          </button>
        </>
      ) : (
        <ActiveShotPanel
          hasCurrentHole={!!currentHole}
          creating={creating}
          started={guestMeasuring ? !!dmStart : shotNextAction === "after"}
          resumed={!guestMeasuring && resumedMeasure}
          dmEnd={dmEnd}
          dmDistance={dmDistance}
          dmLoading={dmLoading}
          shotCount={currentHole?.shots.length ?? 0}
          confirming={confirmingShot}
          lastShot={lastShot}
          guestMode={guestMeasuring}
          onShotStart={handleShotStart}
          onShotEnd={handleShotEnd}
          onCancel={handleCancelShot}
        />
      )}

      {/* C8b: 残り距離カード（グリーンセンター登録済みホールで表示） */}
      {currentHole && (
        <RemainingDistanceCard
          holeNumber={currentHole.hole_number}
          greenCenter={greenCenters[currentHole.hole_number] ?? null}
          remaining={remainingDistance}
          loading={remainingDistanceLoading}
          error={remainingDistanceError}
          onMeasure={handleMeasureRemainingDistance}
          onOpenAiCaddie={handleOpenAiCaddie}
        />
      )}

      {/* 同伴者の計測結果を全画面で表示（同伴者に画面を見せる用）。
          タップで即閉じ、放置しても数秒で自動的に消える。
          閉じたら通常モード（自分の記録）へ自動的に戻る。 */}
      {guestResult && (
        <GuestResultOverlay
          yards={guestResult.yards}
          meters={guestResult.meters}
          onClose={() => {
            setGuestResult(null);
            setGuestMeasuring(false);
          }}
        />
      )}

      {/* グリーンセンター登録ボタンは管理者機能のため一般ユーザーには非表示。
          GreenCenterDialog / handleConfirmGreenCenter / green-dialog state は
          休眠状態で残置（到達不能だが将来の管理者UI再導入用に温存）。 */}

      {/* Modals */}
      {saveCheck && <SaveCheckDialog check={saveCheck} />}

      {confirmEarlyEnd && (
        <FinalConfirmModal
          holes={holes}
          startHole={startHole}
          courseHoles={courseHoles}
          onConfirm={() => {
            setConfirmEarlyEnd(false);
            setEndedEarly(true);
          }}
          onCancel={() => setConfirmEarlyEnd(false)}
        />
      )}

      {greenDialogOpen && currentHole && (
        <GreenCenterDialog
          holeNumber={currentHole.hole_number}
          status={greenDialogStatus}
          errorMessage={greenDialogError}
          onConfirm={handleConfirmGreenCenter}
          onCancel={() => {
            if (greenDialogStatus === "saving") return;
            setGreenDialogOpen(false);
            setGreenDialogStatus("idle");
            setGreenDialogError(null);
          }}
        />
      )}

      {greenToast && (
        <div
          role="status"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 px-4 py-3 rounded-xl
                     bg-emerald-600 text-white text-lg font-semibold shadow-lg"
        >
          ✅ ホール{greenToast.holeNumber}のグリーンセンターを登録しました
        </div>
      )}

      {shotTimeoutToast && (
        <div
          role="status"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 px-4 py-3 rounded-xl
                     bg-amber-600 text-white text-lg font-semibold shadow-lg"
        >
          ⏱ {shotTimeoutToast}
        </div>
      )}

      {draconRankToasts.length > 0 && (
        <div
          role="status"
          className="fixed bottom-24 left-1/2 -translate-x-1/2 z-50 px-4 py-3 rounded-xl
                     bg-green-700 text-white text-sm font-semibold shadow-lg space-y-1 max-w-[90vw] text-center"
        >
          {draconRankToasts.map((m, i) => (
            <p key={i}>{m}</p>
          ))}
        </div>
      )}

    </div>
  );
}

// ── RemainingDistanceCard（C8b Min版・①+②統合） ────────────────────────
//
// グリーンまでの残り距離表示＋AIキャディ遷移を1カードに統合。
// - 未登録ホール: 「グリーン未登録」グレー＋小さく「🏌️ AIキャディに聞く（手動入力）」
// - 登録済み + 未計測: 緑枠＋2カラムボタン（残り距離を計測 / AIキャディに聞く）
// - 計測済み: yards 大文字＋2カラムボタン（再計測 / AIキャディに聞く）
// 残り距離計測は手動オンデマンド (awaitHighAccuracyFix 1回呼出・電池影響ゼロ)。
// AIキャディ遷移は計測済なら distance を URL に乗せて自動連携。

function RemainingDistanceCard({
  holeNumber,
  greenCenter,
  remaining,
  loading,
  error,
  onMeasure,
  onOpenAiCaddie,
}: {
  holeNumber: number;
  greenCenter: { lat: number; lng: number } | null;
  remaining: { holeNumber: number; yards: number; meters: number } | null;
  loading: boolean;
  error: string | null;
  onMeasure: () => void;
  onOpenAiCaddie: () => void;
}) {
  if (!greenCenter) {
    return (
      <div className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 space-y-2">
        <p className="text-sm text-gray-500 text-center">
          📍 このホールはグリーン未登録のため残り距離は計測できません
        </p>
        <button
          onClick={onOpenAiCaddie}
          className="w-full py-2 rounded-lg text-sm font-semibold
                     bg-pink-500 hover:bg-pink-600 active:bg-pink-700 text-white
                     transition-colors active:scale-95"
        >
          {/* Claude API を使う機能の一時停止中は「AI」を外した表記にする（lib/aiApi.ts） */}
          {isAiApiEnabled() ? "🏌️ AIキャディに聞く（距離は手動入力）" : "🏌️ キャディに聞く（距離は手動入力）"}
        </button>
      </div>
    );
  }
  const isFresh = remaining?.holeNumber === holeNumber;
  return (
    <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 space-y-2">
      {isFresh && remaining && (
        <div className="text-center">
          <p className="text-xs text-emerald-600 font-medium">グリーンまで</p>
          <p className="text-5xl font-bold text-emerald-700 tabular-nums leading-tight">
            {remaining.yards}
            <span className="text-2xl ml-0.5">y</span>
          </p>
          <p className="text-xs text-emerald-500">({remaining.meters}m)</p>
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <button
          onClick={onMeasure}
          disabled={loading}
          className="py-3 rounded-lg text-sm font-semibold
                     bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white
                     disabled:opacity-60 disabled:cursor-not-allowed
                     active:scale-95 transition-colors"
        >
          {loading ? (
            <span className="flex items-center justify-center gap-1.5">
              <span className="w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin" />
              <span>測位中…</span>
            </span>
          ) : isFresh ? "📍 再計測" : "📍 残り距離を計測"}
        </button>
        <button
          onClick={onOpenAiCaddie}
          className="py-3 rounded-lg text-sm font-semibold
                     bg-pink-500 hover:bg-pink-600 active:bg-pink-700 text-white
                     transition-colors active:scale-95"
        >
          {isAiApiEnabled() ? "🏌️ AIキャディに聞く" : "🏌️ キャディに聞く"}
        </button>
      </div>
      {error && (
        <p className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-lg p-2 text-center">
          {error}
        </p>
      )}
    </div>
  );
}

// ── GreenCenterDialog ──────────────────────────────────────────────────

function GreenCenterDialog({
  holeNumber, status, errorMessage, onConfirm, onCancel,
}: {
  holeNumber: number;
  status: "idle" | "saving" | "error";
  errorMessage: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
      <div className="w-full max-w-sm bg-white rounded-2xl shadow-xl p-5 space-y-3">
        <h3 className="text-xl font-bold text-emerald-800 text-center">
          📍 ホール{holeNumber} グリーンセンター登録
        </h3>
        <p className="text-lg text-gray-700 leading-relaxed text-center">
          グリーンの中央に立って<br />「登録」を押してください
        </p>
        <p className="text-base text-gray-500 leading-relaxed text-center">
          ※カップの位置ではなく、グリーンの中心点を狙ってください
        </p>
        {status === "error" && errorMessage && (
          <p className="text-base text-red-600 bg-red-50 border border-red-100 rounded-lg p-2 text-center">
            {errorMessage}
          </p>
        )}
        <div className="flex gap-2 pt-1">
          <button
            onClick={onCancel}
            disabled={status === "saving"}
            className="flex-1 py-2.5 rounded-xl text-lg font-semibold
                       bg-gray-100 hover:bg-gray-200 text-gray-700
                       disabled:opacity-50 disabled:cursor-not-allowed
                       active:scale-95 transition-colors"
          >
            キャンセル
          </button>
          <button
            onClick={onConfirm}
            disabled={status === "saving"}
            className="flex-1 py-2.5 rounded-xl text-lg font-semibold
                       bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white
                       disabled:opacity-60 disabled:cursor-not-allowed shadow-sm
                       active:scale-95 transition-colors"
          >
            {status === "saving" ? "📡 取得中…" : "登録"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── HoleTabs ────────────────────────────────────────────────────────

function HoleTabs({
  holes, startHole, activeHoleNumber, onTabClick, onEndRound,
}: {
  holes: Hole[];
  startHole: number;
  activeHoleNumber: number | null;
  onTabClick: (holeNumber: number) => void;
  onEndRound: () => void;
}) {
  const playOrder = Array.from({ length: 18 }, (_, i) => ((startHole - 1 + i) % 18) + 1);
  const holeMap = Object.fromEntries(holes.map((h) => [h.hole_number, h]));
  const tabRefs = useRef<Record<number, HTMLButtonElement | null>>({});

  // Keep active tab in view
  useEffect(() => {
    const num = activeHoleNumber ?? holes.at(-1)?.hole_number;
    if (num) tabRefs.current[num]?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
  }, [activeHoleNumber, holes.length]);

  return (
    <div className="sticky top-0 z-10 -mx-4 px-4 py-2 bg-white border-b border-green-100">
      <div className="overflow-x-auto">
        <div className="flex gap-1 min-w-max">
          {playOrder.map((num) => {
            const hole = holeMap[num] as Hole | undefined;
            const isCompleted = hole?.score !== null && hole?.score !== undefined;
            const isActive = hole && hole.score === null;
            const isFuture = !hole;

            let containerCls = "";
            let numCls = "";
            let scoreTxt: string | null = null;

            if (isCompleted) {
              const d = hole.score! - hole.par;
              if (d <= -2) { containerCls = "bg-yellow-100 border-yellow-300"; numCls = "text-yellow-700"; }
              else if (d === -1) { containerCls = "bg-red-100 border-red-300"; numCls = "text-red-600"; }
              else if (d === 0)  { containerCls = "bg-green-100 border-green-300"; numCls = "text-green-700"; }
              else if (d === 1)  { containerCls = "bg-blue-100 border-blue-300"; numCls = "text-blue-600"; }
              else if (d === 2)  { containerCls = "bg-purple-100 border-purple-300"; numCls = "text-purple-600"; }
              else               { containerCls = "bg-gray-100 border-gray-300"; numCls = "text-gray-600"; }
              scoreTxt = String(hole.score);
            } else if (isActive) {
              containerCls = "bg-green-600 border-green-600 ring-2 ring-green-400 ring-offset-1";
              numCls = "text-white";
            } else {
              containerCls = "bg-gray-50 border-gray-200";
              numCls = "text-gray-300";
            }

            return (
              <button
                key={num}
                ref={(el) => { tabRefs.current[num] = el; }}
                disabled={isFuture}
                onClick={() => onTabClick(num)}
                className={`flex flex-col items-center rounded-xl border px-2.5 py-2 min-w-[3.5rem]
                            transition-colors active:scale-95 ${containerCls}
                            ${isFuture ? "cursor-default" : ""}`}
              >
                <span className={`text-base font-bold leading-tight ${numCls}`}>{num}H</span>
                {scoreTxt && (
                  <span className={`text-sm font-bold leading-none ${numCls}`}>{scoreTxt}</span>
                )}
                {isActive && (
                  <span className="w-1.5 h-1.5 rounded-full bg-white mt-1 animate-pulse" />
                )}
              </button>
            );
          })}
          {/* End-round button immediately after 18H to make termination discoverable */}
          <button
            onClick={onEndRound}
            aria-label="ラウンドを終了する"
            className="flex flex-col items-center justify-center rounded-xl border-2 px-2.5 py-2 min-w-[3.5rem]
                       bg-red-600 hover:bg-red-700 active:bg-red-800 border-red-700 text-white
                       font-bold transition-colors active:scale-95 shadow-md"
          >
            <span className="text-lg leading-tight">🏁</span>
            <span className="text-[11px] leading-tight">終了</span>
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Sub-components ──────────────────────────────────────────────────

function AutoParCard({
  holeNumber, par, onCreate, creating,
}: {
  holeNumber: number;
  par: number;
  onCreate: (par: number) => void;
  creating: boolean;
}) {
  return (
    <div className="card text-center space-y-4">
      <p className="text-sm font-medium text-green-500">ホール {holeNumber}</p>
      <p className="text-7xl font-bold text-green-700">Par {par}</p>
      <button
        onClick={() => onCreate(par)}
        disabled={creating}
        className="w-full py-5 rounded-xl bg-green-600 hover:bg-green-700 active:bg-green-800
                   text-white font-bold text-xl transition-colors disabled:opacity-50"
      >
        {creating ? "開始中..." : "スタート"}
      </button>
    </div>
  );
}

function ParSelector({
  holeNumber, onCreate, creating,
}: {
  holeNumber: number;
  onCreate: (par: number) => void;
  creating: boolean;
}) {
  return (
    <div className="card">
      <p className="text-lg font-bold text-green-700 mb-3 text-center">
        ホール {holeNumber} — パーを選択
      </p>
      <div className="grid grid-cols-3 gap-3">
        {[3, 4, 5].map((p) => (
          <button key={p} onClick={() => onCreate(p)} disabled={creating}
            className="py-8 rounded-xl bg-green-600 hover:bg-green-700 active:bg-green-800
                       text-white font-bold text-5xl transition-colors disabled:opacity-50">
            {p}
          </button>
        ))}
      </div>
    </div>
  );
}

function ActiveHoleCard({
  hole, roundId, penalties, onAddPenalty, onRemovePenalty,
  onShotRecorded, onHoleout,
  editing, onToggleEdit, onUpdateClub, onUpdateLie, onUpdateBallShape, inputMode,
}: {
  hole: Hole;
  roundId: string;
  penalties: number;
  onAddPenalty: () => void;
  onRemovePenalty: () => void;
  onShotRecorded: () => void;
  onHoleout: () => void;
  editing: { id: string; type: "club" | "lie" | "shape" } | null;
  onToggleEdit: (id: string, type: "club" | "lie" | "shape") => void;
  onUpdateClub: (id: string, club: Club) => void;
  onUpdateLie: (id: string, lie: string) => void;
  onUpdateBallShape: (id: string, shape: string) => void;
  inputMode: "post_round" | "realtime";
}) {
  const lastShot = hole.shots.at(-1);
  const prevShot =
    lastShot?.start_lat != null && lastShot?.start_lng != null
      ? { id: lastShot.id, start_lat: lastShot.start_lat, start_lng: lastShot.start_lng }
      : null;

  return (
    <div className="card space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-9 h-9 bg-green-600 rounded-full flex items-center justify-center
                          text-white font-bold text-base">
            {hole.hole_number}
          </div>
          <div>
            <p className="font-bold text-green-900 text-lg">ホール {hole.hole_number}</p>
            <p className="text-sm text-green-500">
              パー{hole.par} · {hole.shots.length}打記録済
              {penalties > 0 && <span className="text-red-500"> +{penalties}罰</span>}
            </p>
          </div>
        </div>
        <div className="flex flex-col items-end gap-1.5">
          <button onClick={onHoleout}
            className="bg-green-600 hover:bg-green-700 text-white font-bold
                       px-5 py-3 rounded-xl text-base transition-colors flex flex-col items-center gap-0.5">
            <span>グリーンオン</span>
            <span className="text-xs font-normal opacity-80">グリーンで押してね</span>
          </button>
        </div>
      </div>

      {/* Shot list shown above the record button */}
      {hole.shots.length > 0 && (
        <ShotList
          shots={hole.shots}
          editing={editing}
          onToggleEdit={onToggleEdit}
          onUpdateClub={onUpdateClub}
          onUpdateLie={onUpdateLie}
          onUpdateBallShape={onUpdateBallShape}
          inputMode={inputMode}
        />
      )}

      <ShotRecorder
        holeId={hole.id}
        roundId={roundId}
        shotNumber={hole.shots.length + 1}
        prevShot={prevShot}
        onShotRecorded={onShotRecorded}
        inputMode={inputMode}
      />

      {penalties > 0 ? (
        <div className="flex items-center justify-between bg-red-50 border border-red-200 rounded-xl px-4 py-3">
          <span className="text-base font-semibold text-red-700">ペナルティ</span>
          <div className="flex items-center gap-3">
            <button
              onClick={onRemovePenalty}
              className="w-10 h-10 rounded-lg bg-white border border-red-200 text-red-600
                         font-bold text-xl transition-colors active:scale-95 hover:bg-red-50"
            >
              −
            </button>
            <span className="text-2xl font-bold text-red-700 tabular-nums w-8 text-center">
              {penalties}
            </span>
            <button
              onClick={onAddPenalty}
              className="w-10 h-10 rounded-lg bg-red-500 hover:bg-red-600 text-white
                         font-bold text-xl transition-colors active:scale-95"
            >
              ＋
            </button>
          </div>
        </div>
      ) : (
        <button
          onClick={onAddPenalty}
          className="w-full py-3 rounded-xl border border-dashed border-red-200 text-red-400
                     text-base font-medium hover:bg-red-50 transition-colors active:scale-95"
        >
          ＋ ペナルティ追加（OB・前進4打など）
        </button>
      )}
    </div>
  );
}

function PuttSelector({
  shotCount, penalties, par, isLastHole, onSelect,
}: {
  shotCount: number;
  penalties: number;
  par: number;
  isLastHole: boolean;
  onSelect: (putts: number) => void;
}) {
  const [selectedPutts, setSelectedPutts] = useState<number | null>(null);

  const total       = selectedPutts != null ? shotCount + penalties + selectedPutts : null;
  const diff        = total != null ? total - par : null;
  const resultLabel = diff != null
    ? diff <= -2 ? "イーグル" : diff === -1 ? "バーディ" :
      diff === 0 ? "パー"     : diff === 1  ? "ボギー"   :
      diff === 2 ? "ダブル"   : `+${diff}`
    : null;

  return (
    <div className="card space-y-4">
      <div className="text-center">
        <p className="text-xl font-bold text-green-800">パット数は？</p>
        <p className="text-base text-green-500">
          ショット {shotCount}打
          {penalties > 0 && <span className="text-red-500"> +{penalties}罰</span>}
          {" "}+ パット
        </p>
      </div>
      <div className="grid grid-cols-4 gap-2">
        {[1, 2, 3, 4, 5, 6, 7, 8].map((putts) => {
          const t = shotCount + penalties + putts;
          const d = t - par;
          const label =
            d <= -2 ? "イーグル" : d === -1 ? "バーディ" :
            d === 0 ? "パー"     : d === 1  ? "ボギー"   :
            d === 2 ? "ダブル"   : `+${d}`;
          const isSelected = selectedPutts === putts;
          const color = isSelected
            ? "border-green-700 bg-green-700 text-white scale-105"
            : d <= -1 ? "border-red-400 bg-red-50 text-red-700" :
              d === 0  ? "border-green-500 bg-green-50 text-green-700" :
              d === 1  ? "border-blue-400 bg-blue-50 text-blue-700" :
              "border-gray-300 bg-gray-50 text-gray-700";
          return (
            <button key={putts} onClick={() => setSelectedPutts(putts)}
              className={`flex flex-col items-center py-5 rounded-2xl border-2 font-bold
                          transition-all active:scale-95 ${color}`}>
              <span className="text-4xl">{putts}</span>
              <span className="text-sm mt-1 font-medium">{label}</span>
              <span className="text-sm font-bold">{t}打</span>
            </button>
          );
        })}
      </div>

      {selectedPutts != null && total != null && resultLabel != null && (
        <div className="space-y-3">
          <div className="text-center py-2 bg-green-50 rounded-xl">
            <p className="text-base text-green-600">
              {shotCount}打
              {penalties > 0 && <span className="text-red-500"> +{penalties}罰</span>}
              {" "}+ {selectedPutts}パット ={" "}
              <span className="font-bold">{total}打</span>
            </p>
            <p className="font-bold text-xl text-green-800">{resultLabel}</p>
          </div>
          <button
            onClick={() => onSelect(selectedPutts)}
            className="w-full py-4 rounded-2xl bg-green-600 hover:bg-green-700 active:bg-green-800
                       text-white font-bold text-xl transition-colors">
            {isLastHole ? "ラウンド終了" : "次のホールへ →"}
          </button>
        </div>
      )}
    </div>
  );
}

function CompletedHoleCard({
  hole, mode, expanded, editing, onToggle, onToggleEdit, onUpdateClub, onUpdateLie, onUpdateBallShape, onUpdateScore,
}: {
  hole: Hole;
  mode: "shot" | "score";
  expanded: boolean;
  editing: { id: string; type: "club" | "lie" | "shape" } | null;
  onToggle: () => void;
  onToggleEdit: (id: string, type: "club" | "lie" | "shape") => void;
  onUpdateClub: (id: string, club: Club) => void;
  onUpdateLie: (id: string, lie: string) => void;
  onUpdateBallShape: (id: string, shape: string) => void;
  onUpdateScore: (holeId: string, newScore: number) => void;
}) {
  const [scoreEditing, setScoreEditing] = useState(false);
  const { text, cls } = scoreLabel(hole.score!, hole.par);

  return (
    <div className="card">
      {/* Header row */}
      <div className="flex items-center justify-between gap-1">
        <button onClick={onToggle} className="flex-1 flex items-center gap-2 min-w-0 text-left">
          <div className="w-8 h-8 bg-green-100 rounded-full flex items-center justify-center
                          text-green-700 font-bold text-sm shrink-0">
            {hole.hole_number}
          </div>
          <span className="text-base text-green-600 font-medium truncate">
            {mode === "score" ? (
              <>Par{hole.par} · {hole.score}打 / {hole.putts}P</>
            ) : (
              <>
                Par{hole.par} · {hole.shots.length}打
                {(hole.penalties ?? 0) > 0 && <span className="text-red-500">+{hole.penalties}罰</span>}
                +{hole.putts}P
              </>
            )}
          </span>
        </button>
        <div className="flex items-center gap-1 shrink-0">
          <span className={`px-2.5 py-1 rounded-full text-sm font-bold ${cls}`}>{text}</span>
          <button
            onClick={() => setScoreEditing((v) => !v)}
            className={`p-2.5 rounded-lg text-xl leading-none transition-colors ${
              scoreEditing ? "text-green-700 bg-green-100" : "text-green-300 hover:text-green-500"
            }`}
            aria-label="スコア修正"
          >
            ✏
          </button>
          <button onClick={onToggle} className="text-green-300 text-base p-2.5">
            {expanded ? "▲" : "▼"}
          </button>
        </div>
      </div>

      {/* Inline score editor */}
      {scoreEditing && (
        <ScoreEditor
          hole={hole}
          onSave={onUpdateScore}
          onClose={() => setScoreEditing(false)}
        />
      )}

      {/* Shot detail (expandable). Read-only after the hole is logged — keep
          showing values entered during the round (or post-round via stats). */}
      {expanded && hole.shots.length > 0 && (
        <div className="mt-3 pt-3 border-t border-green-50">
          <ShotList
            shots={hole.shots}
            editing={editing}
            onToggleEdit={onToggleEdit}
            onUpdateClub={onUpdateClub}
            onUpdateLie={onUpdateLie}
            onUpdateBallShape={onUpdateBallShape}
            inputMode="realtime"
          />
        </div>
      )}
    </div>
  );
}

// ── ScoreEditor ───────────────────────────────────────────────────────

function ScoreEditor({ hole, onSave, onClose }: {
  hole: Hole;
  onSave: (holeId: string, newScore: number) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(hole.score ?? 1);

  function clamp(n: number) { return Math.max(1, n); }

  return (
    <div className="flex items-center gap-2 py-3 mt-2 border-t border-green-50">
      <button
        onClick={() => setValue((v) => clamp(v - 1))}
        className="w-14 h-14 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700
                   font-bold text-2xl transition-colors active:scale-95"
      >
        −
      </button>
      <input
        type="number"
        value={value}
        min={1}
        onChange={(e) => {
          const n = parseInt(e.target.value);
          if (!isNaN(n)) setValue(clamp(n));
        }}
        className="w-16 text-center text-2xl font-bold text-green-800
                   border-b-2 border-green-400 bg-transparent outline-none"
      />
      <button
        onClick={() => setValue((v) => v + 1)}
        className="w-14 h-14 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700
                   font-bold text-2xl transition-colors active:scale-95"
      >
        ＋
      </button>
      <div className="flex gap-1.5 ml-auto">
        <button onClick={onClose}
          className="px-4 py-3 rounded-lg border border-gray-200 text-gray-500 text-sm font-bold">
          閉じる
        </button>
        <button
          onClick={() => { onSave(hole.id, value); onClose(); }}
          className="px-4 py-3 rounded-lg bg-green-600 hover:bg-green-700 text-white text-sm font-bold transition-colors"
        >
          保存
        </button>
      </div>
    </div>
  );
}

// ── ShotList ─────────────────────────────────────────────────────────
// Button order: 番手 → 球筋 → ライ

function ShotList({
  shots, editing, onToggleEdit, onUpdateClub, onUpdateLie, onUpdateBallShape, inputMode,
}: {
  shots: Shot[];
  editing: { id: string; type: "club" | "lie" | "shape" } | null;
  onToggleEdit: (id: string, type: "club" | "lie" | "shape") => void;
  onUpdateClub: (id: string, club: Club) => void;
  onUpdateLie: (id: string, lie: string) => void;
  onUpdateBallShape: (id: string, shape: string) => void;
  inputMode: "post_round" | "realtime";
}) {
  const isPostRound = inputMode === "post_round";
  return (
    <div className="space-y-1">
      {[...shots].sort((a, b) => a.shot_number - b.shot_number).map((shot) => {
        const clubOpen  = editing?.id === shot.id && editing.type === "club";
        const shapeOpen = editing?.id === shot.id && editing.type === "shape";
        const lieOpen   = editing?.id === shot.id && editing.type === "lie";
        const clubLabel = shot.club ? (CLUB_LABELS[shot.club as Club] ?? shot.club) : null;

        return (
          <div key={shot.id} className="border-b border-green-50 last:border-0">
            {/* Row: 番手 → 球筋 → ライ */}
            <div className="flex items-center justify-between py-3">
              <span className="text-base font-medium text-green-700">
                第{shot.shot_number}打
              </span>
              <div className="flex items-center gap-2">
                {shot.distance_yards && (
                  <span className="text-sm font-semibold text-green-600 tabular-nums">
                    {shot.distance_yards}y
                  </span>
                )}
                {/* ① 番手 — hidden in post_round mode (entered later in stats) */}
                {!isPostRound && (
                  <button
                    onClick={() => onToggleEdit(shot.id, "club")}
                    className={`text-sm px-3 py-2.5 rounded-lg border font-bold transition-colors ${
                      clubLabel
                        ? clubOpen
                          ? "bg-green-700 border-green-700 text-white"
                          : "bg-green-600 border-green-600 text-white"
                        : clubOpen
                          ? "bg-green-100 border-green-400 text-green-700"
                          : "bg-gray-50 border-gray-200 text-gray-400"
                    }`}
                  >
                    {clubLabel ?? "番手"}
                  </button>
                )}
                {/* ② 球筋 */}
                <button
                  onClick={() => onToggleEdit(shot.id, "shape")}
                  className={`text-sm px-3 py-2.5 rounded-lg border font-bold transition-colors ${
                    shot.ball_shape
                      ? shapeOpen
                        ? "bg-green-700 border-green-700 text-white"
                        : "bg-green-100 border-green-300 text-green-700"
                      : shapeOpen
                        ? "bg-green-100 border-green-400 text-green-700"
                        : "bg-gray-50 border-gray-200 text-gray-400"
                  }`}
                >
                  {shot.ball_shape ? BALL_SHAPE_SHORT[shot.ball_shape] ?? shot.ball_shape : "球筋"}
                </button>
                {/* ③ ライ */}
                <button
                  onClick={() => onToggleEdit(shot.id, "lie")}
                  className={`text-sm px-3 py-2.5 rounded-lg border font-bold transition-colors ${
                    shot.lie_type
                      ? lieOpen
                        ? "bg-green-700 border-green-700 text-white"
                        : "bg-green-100 border-green-300 text-green-700"
                      : lieOpen
                        ? "bg-green-100 border-green-400 text-green-700"
                        : "bg-gray-50 border-gray-200 text-gray-400"
                  }`}
                >
                  {lieLabelShort(shot.lie_type)}
                </button>
              </div>
            </div>

            {/* Club picker — only available in realtime mode */}
            {clubOpen && !isPostRound && (
              <div className="pb-2 space-y-1.5">
                {[WOOD_CLUBS, UTIL_CLUBS, IRON_CLUBS, WEDGE_CLUBS].map((row, i) => (
                  <div
                    key={i}
                    className="grid gap-1.5"
                    style={{ gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))` }}
                  >
                    {row.map((c) => (
                      <button key={c} onClick={() => onUpdateClub(shot.id, c)}
                        className={`py-3.5 rounded-lg text-sm font-bold border transition-colors ${
                          shot.club === c
                            ? "bg-green-600 border-green-600 text-white"
                            : "bg-white border-green-200 text-green-800 hover:bg-green-50"
                        }`}>
                        {CLUB_LABELS[c]}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}

            {/* Ball shape picker */}
            {shapeOpen && (
              <div className="grid grid-cols-4 gap-1.5 pb-2">
                {BALL_SHAPE_OPTIONS.map((shape) => (
                  <button key={shape} onClick={() => onUpdateBallShape(shot.id, shape)}
                    className={`py-3.5 rounded-lg text-sm font-bold border transition-colors ${
                      shot.ball_shape === shape
                        ? "bg-green-600 border-green-600 text-white"
                        : "bg-white border-green-200 text-green-700 hover:bg-green-50"
                    }`}>
                    {shape}
                  </button>
                ))}
              </div>
            )}

            {/* Lie picker (2-stage) */}
            {lieOpen && (
              <LiePicker
                shotId={shot.id}
                currentLie={shot.lie_type}
                onSave={onUpdateLie}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── LiePicker: 2-stage lie selection ─────────────────────────────────
// Stage 1: FW / 右 / 左 / ショート / オーバー
// Stage 2 (non-FW): OB / ペナ / バンカー / ラフ → count 1-8

function LiePicker({
  shotId, currentLie, onSave,
}: {
  shotId: string;
  currentLie: string | null;
  onSave: (shotId: string, lie: string) => void;
}) {
  const init = parseLieParts(currentLie);
  const [s1, setS1] = useState<LieS1 | null>(init.s1);
  const [s2, setS2] = useState<LieS2 | null>(init.s2);
  const [count, setCount] = useState<number | null>(init.count);

  function selectS1(val: LieS1) {
    setS1(val);
    setS2(null);
    setCount(null);
    if (val === "fairway") {
      onSave(shotId, "fairway");
    }
  }

  function selectS2(val: LieS2) {
    setS2(val);
    setCount(null);
  }

  function selectCount(n: number) {
    setCount(n);
    if (!s1 || !s2) return;
    onSave(shotId, `${s1}:${s2}:${n}`);
  }

  return (
    <div className="pb-2 space-y-2">
      {/* Stage 1 */}
      <div className="grid grid-cols-5 gap-1.5">
        {LIE_S1.map((val) => (
          <button key={val} onClick={() => selectS1(val)}
            className={`py-3.5 rounded-lg text-sm font-bold border transition-colors ${
              s1 === val
                ? "bg-green-600 border-green-600 text-white"
                : "bg-white border-green-200 text-green-700 hover:bg-green-50"
            }`}>
            {LIE_S1_LABEL[val]}
          </button>
        ))}
      </div>

      {/* Stage 2: shown when non-fairway selected */}
      {s1 && s1 !== "fairway" && (
        <div className="grid grid-cols-4 gap-1.5">
          {LIE_S2.map((val) => (
            <button key={val} onClick={() => selectS2(val)}
              className={`py-3.5 rounded-lg text-sm font-bold border transition-colors ${
                s2 === val
                  ? "bg-orange-500 border-orange-500 text-white"
                  : "bg-white border-orange-200 text-orange-700 hover:bg-orange-50"
              }`}>
              {LIE_S2_LABEL[val]}
            </button>
          ))}
        </div>
      )}

      {/* Count 1-8: shown when stage 2 selected */}
      {s1 && s1 !== "fairway" && s2 && (
        <>
          <p className="text-sm text-gray-400 font-medium">回数</p>
          <div className="grid grid-cols-4 gap-1.5">
            {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
              <button key={n} onClick={() => selectCount(n)}
                className={`py-3.5 rounded-lg text-base font-bold border transition-colors ${
                  count === n
                    ? "bg-gray-600 border-gray-600 text-white"
                    : "bg-white border-gray-200 text-gray-700 hover:bg-gray-50"
                }`}>
                {n}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ── Distance measurement clubs ────────────────────────────────────────
// スタッツ(番手別集計)の対象に合わせ、types の CLUBS 全24本（putter は対象外）。
const DM_CLUBS: { value: string; label: string }[] = CLUBS.map((c) => ({
  value: c,
  label: c === "1w" ? "1W（ドライバー）" : CLUB_LABELS[c],
}));

// ── ScoreEntryCard: score mode hole completion ────────────────────────

function ScoreEntryCard({
  hole, isLastHole, onComplete, roundShotHistory, onShotDistanceRecorded, inputMode,
}: {
  hole: Hole;
  isLastHole: boolean;
  onComplete: (score: number, putts: number) => void;
  roundShotHistory: RoundShotEntry[];
  onShotDistanceRecorded: (entry: RoundShotEntry) => void;
  inputMode: "post_round" | "realtime";
}) {
  // DM panel is visible in both modes — only the per-club controls (clubドロップダウン
  // and the persist-to-shot_distances "記録する" button) are realtime-only, since
  // shot_distances.club is NOT NULL. In post_round, users still get the live
  // distance readout + in-round cumulative history.
  const dmCanSave = inputMode === "realtime";
  const [strokes, setStrokes] = useState(hole.score ?? hole.par);
  const [putts, setPutts]     = useState(hole.putts ?? 2);

  // Distance measurement state — auto-expand in post_round mode so the GPS
  // distance buttons are visible the moment the hole opens (post_round users
  // rely on DM for per-shot position capture; entry-button-then-tap is
  // friction they don't need).
  const [showDM, setShowDM]         = useState(inputMode === "post_round");
  const [showHistory, setShowHistory] = useState(false);
  const [dmStart, setDmStart]       = useState<{lat: number; lng: number} | null>(null);
  const [dmEnd, setDmEnd]           = useState<{lat: number; lng: number} | null>(null);
  const [dmLoading, setDmLoading]   = useState<"idle" | "start" | "end">("idle");
  const [dmDistance, setDmDistance] = useState<{yards: number; meters: number} | null>(null);
  const [dmClub, setDmClub]         = useState("1w");
  const [dmSaved, setDmSaved]       = useState(false);
  const [dmHistory, setDmHistory]   = useState<Array<{club: string; yards: number; meters: number}>>([]);
  // Sequential button enforcement: which action is up next
  const [nextAction, setNextAction] = useState<"before" | "after">("before");

  // Reset DM state when the hole changes (1H → 2H, etc.) — keep DM expanded
  // in post_round mode across hole changes so buttons stay visible.
  useEffect(() => {
    setShowDM(inputMode === "post_round");
    setDmStart(null);
    setDmEnd(null);
    setDmDistance(null);
    setDmSaved(false);
    setNextAction("before");
  }, [hole.id, inputMode]);

  async function handleDmStart() {
    setDmLoading("start");
    try {
      const best = await getBestShotPosition();
      if (!best) return;
      setDmStart({ lat: best.lat, lng: best.lng });
      setDmEnd(null);
      setDmDistance(null);
      setNextAction("after");
    } finally {
      setDmLoading("idle");
    }
  }

  async function handleDmEnd() {
    if (!dmStart) return;
    setDmLoading("end");
    try {
      const best = await getBestShotPosition();
      if (!best) return;
      const endLat = best.lat;
      const endLng = best.lng;
      setDmEnd({ lat: endLat, lng: endLng });
      const distM = calculateDistance(
        { latitude: dmStart.lat, longitude: dmStart.lng },
        { latitude: endLat, longitude: endLng }
      );
      const distY = metersToYards(distM);
      setDmDistance({ yards: distY, meters: Math.round(distM * 10) / 10 });
      setNextAction("before");
    } finally {
      setDmLoading("idle");
    }
  }

  async function handleDmSave() {
    if (!dmDistance) return;
    const supabase = createClient();
    // 先回り：圏外なら auth 通信を一切叩かず端末バッファへ。getSession() も失効時に
    // 更新通信（/auth/v1/token）を誘発し得るため呼ばない。user_id は未解決のまま積み、
    // flush（オンライン）時に getUser で補完する。オンライン時は従来どおり。
    if (isOffline()) {
      void putShotDistance({
        id: crypto.randomUUID(),
        club: dmClub,
        distance_yards: dmDistance.yards,
        distance_meters: dmDistance.meters,
        created_at: new Date().toISOString(),
      });
    } else {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;
      await supabase.from("shot_distances").insert({
        user_id: user.id,
        club: dmClub,
        distance_yards: dmDistance.yards,
        distance_meters: dmDistance.meters,
      });
    }
    onShotDistanceRecorded({ holeNumber: hole.hole_number, club: dmClub, yards: dmDistance.yards, meters: dmDistance.meters });
    setDmHistory((prev) => [...prev, { club: dmClub, yards: dmDistance.yards, meters: dmDistance.meters }]);
    setDmSaved(true);
    setTimeout(() => {
      setDmStart(null);
      setDmEnd(null);
      setDmDistance(null);
      setDmSaved(false);
      setNextAction("before");
    }, 1500);
  }

  const diff = strokes - hole.par;
  const resultLabel =
    diff <= -2 ? "イーグル" : diff === -1 ? "バーディ" :
    diff === 0  ? "パー"     : diff === 1  ? "ボギー"   :
    diff === 2  ? "ダブル"   : `+${diff}`;

  const resultColor =
    diff <= -2 ? "text-yellow-600" : diff === -1 ? "text-red-500" :
    diff === 0  ? "text-green-600" : diff === 1  ? "text-blue-500" : "text-gray-500";

  return (
    <div className="card space-y-5">
      {/* Header */}
      <div className="text-center">
        <div className="flex items-center justify-center gap-2 mb-1">
          <div className="w-8 h-8 bg-green-600 rounded-full flex items-center justify-center
                          text-white font-bold text-sm">
            {hole.hole_number}
          </div>
          <p className="text-xl font-bold text-green-800">ホール {hole.hole_number}</p>
        </div>
        <p className="text-base text-green-500">パー {hole.par}</p>
      </div>

      {/* Shot distance measurement — visible in both modes. Club picker /
          persist-save are gated by dmCanSave further below. */}
      <div className="space-y-2">
        {dmHistory.length > 0 && (
          <div className="bg-green-50 rounded-xl px-4 py-3 space-y-1.5">
            <p className="text-xs font-semibold text-green-500 mb-1">飛距離記録</p>
            {dmHistory.map((r, i) => (
              <div key={i} className="flex justify-between text-sm">
                <span className="text-green-600 font-medium">
                  {DM_CLUBS.find((c) => c.value === r.club)?.label ?? r.club}
                </span>
                <span className="font-bold text-green-800 tabular-nums">
                  {r.yards}y ({Math.round(r.meters)}m)
                </span>
              </div>
            ))}
          </div>
        )}
        {!showDM ? (
          <>
            <button
              onClick={() => setShowDM(true)}
              className="w-full py-5 rounded-2xl border-2 border-green-300 bg-green-50 text-green-700
                         hover:bg-green-100 font-bold text-base transition-colors active:scale-95"
            >
              📍 このショットの飛距離を記録する
            </button>
            <button
              onClick={() => setShowHistory((v) => !v)}
              className="w-full py-1.5 text-sm text-green-600 font-medium text-center hover:underline"
            >
              📋 今日のショット記録を見る
              {roundShotHistory.length > 0 && ` (${roundShotHistory.length}件)`}
            </button>
            {showHistory && (
              <div className="bg-green-50 rounded-xl p-4 space-y-2">
                <p className="text-sm font-semibold text-green-700 text-center">今日のショット記録</p>
                {roundShotHistory.length === 0 ? (
                  <p className="text-sm text-gray-400 text-center py-2">まだ記録がありません</p>
                ) : (
                  <div className="space-y-1.5">
                    {roundShotHistory.map((entry, i) => (
                      <div key={i} className="flex items-center justify-between text-sm border-b border-green-100 pb-1.5 last:border-0 last:pb-0">
                        <span className="text-green-600 font-medium w-10">{entry.holeNumber}H</span>
                        <span className="text-green-700 flex-1 text-center">
                          {DM_CLUBS.find((c) => c.value === entry.club)?.label ?? entry.club}
                        </span>
                        <span className="font-bold text-green-900 tabular-nums">
                          {entry.yards}y ({Math.round(entry.meters)}m)
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <button
                  onClick={() => setShowHistory(false)}
                  className="w-full pt-1 text-xs text-gray-400 text-center"
                >
                  閉じる
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="border-2 border-green-200 rounded-2xl p-4 space-y-3 bg-green-50">
            {dmCanSave && (
              <div>
                <p className="text-xs font-semibold text-green-600 mb-1.5">使用クラブ</p>
                <select
                  value={dmClub}
                  onChange={(e) => setDmClub(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-green-200 bg-white text-green-900
                             text-sm font-medium focus:outline-none focus:ring-2 focus:ring-green-400"
                >
                  {DM_CLUBS.map((c) => (
                    <option key={c.value} value={c.value}>{c.label}</option>
                  ))}
                </select>
              </div>
            )}
            <button
              onClick={handleDmStart}
              disabled={dmLoading !== "idle" || nextAction !== "before"}
              className={`w-full py-4 rounded-2xl border-2 font-bold text-base transition-colors
                          active:scale-95 disabled:cursor-not-allowed ${
                nextAction === "before"
                  ? "border-green-600 bg-green-500 hover:bg-green-600 text-white shadow-md"
                  : "border-green-200 bg-white text-green-400 opacity-60"
              }`}
            >
              {dmLoading === "start" ? "📡 GPS取得中..." : dmStart ? "✅ 打点を記録済み" : "📍 打つ前に押してね"}
            </button>
            <button
              onClick={handleDmEnd}
              disabled={dmLoading !== "idle" || nextAction !== "after"}
              className={`w-full py-4 rounded-2xl border-2 font-bold text-base transition-colors
                          active:scale-95 disabled:cursor-not-allowed ${
                nextAction === "after"
                  ? "border-green-600 bg-green-500 hover:bg-green-600 text-white shadow-md"
                  : "border-green-200 bg-white text-green-400 opacity-60"
              }`}
            >
              {dmLoading === "end" ? "📡 GPS取得中..." : dmEnd ? "✅ 着地点を記録済み" : "📍 止まった場所で押してね"}
            </button>
            {dmDistance && (
              <div className="bg-white rounded-xl px-4 py-3 text-center border border-green-200">
                <p className="text-xs text-green-500 mb-0.5">飛距離</p>
                <p className="text-2xl font-bold text-green-900 tabular-nums">
                  {dmDistance.yards}ヤード（{Math.round(dmDistance.meters)}m）
                </p>
              </div>
            )}
            <div className="flex gap-2">
              <button
                onClick={() => {
                  setShowDM(false);
                  setDmStart(null);
                  setDmEnd(null);
                  setDmDistance(null);
                  setDmSaved(false);
                  setNextAction("before");
                }}
                className="flex-1 py-3 rounded-xl border border-gray-200 text-gray-500
                           hover:bg-gray-50 text-sm font-medium transition-colors active:scale-95"
              >
                閉じる
              </button>
              {dmDistance && dmCanSave && (
                <button
                  onClick={handleDmSave}
                  disabled={dmSaved}
                  className="flex-1 py-3 rounded-xl bg-green-600 hover:bg-green-700 text-white
                             font-bold text-sm transition-colors active:scale-95 disabled:opacity-60"
                >
                  {dmSaved ? "✅ 保存済み" : "記録する"}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Stroke counter */}
      <div className="space-y-2">
        <p className="text-sm font-semibold text-green-600 text-center">スコア（打数）</p>
        <div className="flex items-center justify-center gap-6">
          <button
            onClick={() => setStrokes((v) => Math.max(1, v - 1))}
            className="w-14 h-14 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700
                       font-bold text-2xl transition-colors active:scale-95"
          >
            −
          </button>
          <span className="text-6xl font-bold text-green-900 tabular-nums w-16 text-center">
            {strokes}
          </span>
          <button
            onClick={() => setStrokes((v) => v + 1)}
            className="w-14 h-14 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700
                       font-bold text-2xl transition-colors active:scale-95"
          >
            ＋
          </button>
        </div>
        <p className={`text-center text-lg font-bold ${resultColor}`}>{resultLabel}</p>
      </div>

      {/* Putt counter */}
      <div className="space-y-2">
        <p className="text-sm font-semibold text-green-600 text-center">パット数</p>
        <div className="flex items-center justify-center gap-6">
          <button
            onClick={() => setPutts((v) => Math.max(0, v - 1))}
            className="w-14 h-14 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700
                       font-bold text-2xl transition-colors active:scale-95"
          >
            −
          </button>
          <span className="text-6xl font-bold text-green-900 tabular-nums w-16 text-center">
            {putts}
          </span>
          <button
            onClick={() => setPutts((v) => v + 1)}
            className="w-14 h-14 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700
                       font-bold text-2xl transition-colors active:scale-95"
          >
            ＋
          </button>
        </div>
      </div>

      <button
        onClick={() => onComplete(strokes, putts)}
        className="w-full py-4 rounded-2xl bg-green-600 hover:bg-green-700 active:bg-green-800
                   text-white font-bold text-xl transition-colors"
      >
        {isLastHole ? "ラウンド終了" : "次のホールへ →"}
      </button>
    </div>
  );
}

// ── Wind compass ──────────────────────────────────────────────────────

// ── 始点・終点の位置の選び方 ──────────────────────────────────────────

// 「打つ前」を押してから裏で始点を集める最大時間。これを過ぎて届いた位置は使わない。
const START_CAPTURE_MS = 10 * 1000;
// 採用した位置の誤差がこれを超えていたら、始点を不確かとする。
const START_UNCERTAIN_M = 20;
// 「打つ前」からこの時間以内の「打った後」は押し間違いとみなして無視する。
const END_IGNORE_MS = 3 * 1000;
// 押した直後の位置からこれ以上離れたら、歩き始めた後の位置とみなす（直後の位置の誤差が
// これより大きければ、その誤差の範囲までは同じ場所とみなす）。
const START_NEAR_M = 5;
// 続けて届いた2つの位置がこれより速く離れていたら、先の位置は古いものとみなす（カートより速い）。
const START_MAX_SPEED_MPS = 10;
// 端末の時計と位置情報の時刻のわずかなずれを許す幅。
const FIX_CLOCK_TOLERANCE_MS = 1000;

type StartCapture = {
  pressedAt: number; // 「打つ前」を押した時刻（Date.now()）
  holeNumber: number;
  holeId: string;
  previousStart: { lat: number; lng: number } | null; // 前回の開始地点（同じ座標は使わない）
  last: GpsPoint | null; // 押した後に測られた、直前の位置（次の位置との速さを見る）
  first: GpsPoint | null; // 押した後に測られた最初の位置（＝押した直後の位置）
  best: GpsPoint | null; // 押した直後の位置の近くで、最も誤差の小さい位置
  stale: GpsPoint | null; // 押す前に測られた位置（新しい位置が無いときの控え）
  timer: ReturnType<typeof setTimeout>;
};

// ボタンを押した時刻より後に測られた位置か。
function isMeasuredAfter(p: GpsPoint, pressedAt: number): boolean {
  return p.timestamp >= pressedAt - FIX_CLOCK_TOLERANCE_MS;
}

// 「打つ前」の直後に押された「打った後」か。再開した計測（startPressedAt が null）は対象外。
function isEndTooSoon(startPressedAt: number | null, now: number): boolean {
  return startPressedAt !== null && now - startPressedAt <= END_IGNORE_MS;
}

// 座標が完全に同じかを比べるためのキー。サーバーは小数7桁（約1cm）に丸めて保存するので、
// 端末の値も同じ桁にそろえる（そろえないと、画面を開き直した後に一致を見逃す）。
function positionKey(p: { lat: number; lng: number }): string {
  return `${p.lat.toFixed(7)},${p.lng.toFixed(7)}`;
}

function distanceBetween(a: GpsPoint, b: GpsPoint): number {
  return calculateDistance(
    { latitude: a.lat, longitude: a.lng },
    { latitude: b.lat, longitude: b.lng },
  );
}

function isNearStart(base: GpsPoint, p: GpsPoint): boolean {
  return distanceBetween(base, p) <= Math.max(START_NEAR_M, base.accuracy);
}

// 人やカートの移動では説明できない離れ方か（両方の誤差を差し引いて判断する）。
function isImpossibleMove(from: GpsPoint, to: GpsPoint): boolean {
  const seconds = (to.timestamp - from.timestamp) / 1000;
  const movedM = distanceBetween(from, to) - from.accuracy - to.accuracy;
  return movedM > START_MAX_SPEED_MPS * seconds;
}

// そのホールで最後に記録したショットの開始地点（画面を開き直した直後の「前回」の代わり）。
function lastRecordedStart(shots: Shot[]): { lat: number; lng: number } | null {
  const shot = shots.at(-1);
  if (shot?.start_lat == null || shot.start_lng == null) return null;
  return { lat: shot.start_lat, lng: shot.start_lng };
}

// 届いた位置を始点の候補に加える。候補が変わったら true。
function addStartFix(capture: StartCapture, p: GpsPoint): boolean {
  // 前回の開始地点と座標が完全に同じ＝端末が覚えていた古い位置。
  const prev = capture.previousStart;
  if (prev && positionKey(prev) === positionKey(p)) return false;
  if (!isMeasuredAfter(p, capture.pressedAt)) {
    if (capture.best || (capture.stale && p.timestamp <= capture.stale.timestamp)) return false;
    capture.stale = p;
    return true;
  }
  const last = capture.last;
  // 測られた順が前後して届いた位置は使わない。
  if (last && p.timestamp < last.timestamp) return false;
  capture.last = p;
  // 直前の位置から一瞬で離れたら、それまでの位置は古いものとして捨て、ここから選び直す。
  if (!capture.first || !capture.best || (last && isImpossibleMove(last, p))) {
    capture.first = p;
    capture.best = p;
    return true;
  }
  if (p.accuracy >= capture.best.accuracy) return false;
  // 打った後に歩き始めた位置を採らないよう、押した直後の位置から離れたものは使わない。
  if (!isNearStart(capture.first, p) || !isNearStart(capture.best, p)) return false;
  capture.best = p;
  return true;
}

// 集めた候補から始点を決める。位置が1つも無ければ null。不確かとするのは、押した後に
// 測られた位置が無いときと、採用した位置の誤差が大きいときだけ。
function resolveStart(
  capture: StartCapture,
): { start: { lat: number; lng: number }; uncertain: boolean } | null {
  const chosen = capture.best ?? capture.stale;
  if (!chosen) return null;
  const uncertain = !capture.best || capture.best.accuracy > START_UNCERTAIN_M;
  return { start: { lat: chosen.lat, lng: chosen.lng }, uncertain };
}

// 終点待ち。lib/gps の awaitHighAccuracyFix と同じ条件（誤差5m以内・最大10秒・
// エラーなら null）に「押した時刻より後に測られた位置」を加えたもの。古い位置が
// 先に届いても、監視を続けたまま次の位置を待つ。
function awaitFixMeasuredAfter(pressedAt: number): Promise<GpsPoint | null> {
  if (typeof window === "undefined" || !("geolocation" in navigator)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: GpsPoint | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      navigator.geolocation.clearWatch(watchId);
      resolve(value);
    };
    const timer = setTimeout(() => settle(null), DEFAULT_ACCURACY_TIMEOUT_MS);
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const point: GpsPoint = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          timestamp: pos.timestamp ?? Date.now(),
        };
        if (point.accuracy <= GOOD_ACCURACY_M && isMeasuredAfter(point, pressedAt)) settle(point);
      },
      (err) => {
        console.error("[gps] awaitFixMeasuredAfter ERR", { code: err.code, message: err.message });
        settle(null);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    );
  });
}

// ── 保存前の確認（始点が不確か・始点が前の計測と同じ・第1打の1Wの距離が極端）────────────────

const DRIVER_CHECK_MIN_YARDS = 50;
const DRIVER_CHECK_MAX_YARDS = 350;

// "leave" は、確認中に別画面へ移って答えられないとき（画面には出さない）。
type SaveCheckAnswer = "save" | "continue" | "discard" | "leave";

type SaveCheck = {
  uncertain: boolean; // 始点が不確か（全番手）
  reused: boolean; // 始点が、保存済みショットの始点と同じ（全番手）
  range: "short" | "long" | null; // 距離が極端（自動で1Wになる第1打のみ）
  holeNumber: number;
  shotNumber: number;
  yards: number;
  meters: number;
  resolve: (answer: SaveCheckAnswer) => void;
};

function SaveCheckDialog({ check }: { check: SaveCheck }) {
  const { uncertain, reused, range, resolve } = check;
  const choices: { answer: SaveCheckAnswer; label: string }[] = [
    // 前の開始地点のままでは、続けても正しく測れないので「計測を続ける」は出さない。
    ...(range === "short" && !reused ? [{ answer: "continue" as const, label: "計測を続ける" }] : []),
    ...(uncertain || reused || range === "long" ? [{ answer: "discard" as const, label: "記録しない" }] : []),
    { answer: "save", label: "このまま保存" },
  ];
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        className="bg-white rounded-2xl max-w-sm w-full p-6 space-y-4 shadow-xl text-center"
      >
        {reused && (
          <p className="text-lg font-bold text-amber-700">前の計測の開始地点が使われています</p>
        )}
        {uncertain && <p className="text-lg font-bold text-amber-700">開始地点が不確かです</p>}
        {range && <p className="text-lg font-bold text-green-800">この距離で正しいですか？</p>}
        <div>
          <p className="text-base text-gray-600">{check.holeNumber}番ホール 第{check.shotNumber}打</p>
          <p className="text-3xl font-bold text-green-900 tabular-nums">{check.yards}ヤード</p>
          <p className="text-base text-gray-600 tabular-nums">（{check.meters}m）</p>
        </div>
        <div className="space-y-2">
          {choices.map(({ answer, label }) => (
            <button
              key={answer}
              onClick={() => resolve(answer)}
              className="w-full py-3.5 rounded-xl bg-white border-2 border-green-600 hover:bg-green-50
                         active:bg-green-100 text-green-800 text-lg font-bold transition-colors"
            >
              {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── 計測途中状態の永続化（A）──────────────────────────────────────────
// ポケットで画面が消える→バックグラウンドでページ破棄→再読込、誤ってホールを
// 切り替える、で揮発する「打つ前」の地点を端末に退避し、同じホールに戻ったときに
// 計測を再開するためのキー。1つのキーに「進行中ラウンド1つ分・ホール番号ごとの地点」を
// まとめて持つ。既存の UNFINISHED_ROUND_FLAG（lib/gps.ts）とは別物。beforeunload では消さない。
// 旧形式（ラウンド・ホール1件だけを持つ形）は version が無いので読み込まずに捨てる。
const DM_INFLIGHT_KEY = "golf_caddie_dm_inflight";
const DM_INFLIGHT_VERSION = 2;

// キャンセル後に「元に戻す」を出しておく時間。
const CANCEL_UNDO_MS = 10 * 1000;

type DmInflightEntry = {
  holeId: string;
  start: { lat: number; lng: number };
  startedAt: number; // 「打つ前」を押した時刻（ミリ秒・Date.now()）。15分期限の起点
  uncertain?: boolean; // 始点が不確か（保存前に確認する）。無ければ確か
  ending?: boolean; // 終了処理中（「打った後」を押した）。開き直しても計測中に戻さない
};

type DmInflightStore = {
  version: typeof DM_INFLIGHT_VERSION;
  roundId: string;
  holes: Record<string, DmInflightEntry>; // キーはホール番号
};

function isInflightExpired(startedAt: number): boolean {
  return Date.now() - startedAt > getShotWatchTimeoutMs();
}

function readDmInflightStore(): DmInflightStore | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(DM_INFLIGHT_KEY);
    if (!raw) return null;
    const store = JSON.parse(raw) as Partial<DmInflightStore> | null;
    if (
      !store ||
      store.version !== DM_INFLIGHT_VERSION ||
      typeof store.roundId !== "string" ||
      !store.holes ||
      typeof store.holes !== "object"
    ) {
      // 旧形式・壊れたデータは捨てる。
      localStorage.removeItem(DM_INFLIGHT_KEY);
      return null;
    }
    return store as DmInflightStore;
  } catch {
    return null;
  }
}

function writeDmInflightStore(store: DmInflightStore): void {
  if (typeof window === "undefined") return;
  try {
    if (Object.keys(store.holes).length === 0) {
      localStorage.removeItem(DM_INFLIGHT_KEY);
    } else {
      localStorage.setItem(DM_INFLIGHT_KEY, JSON.stringify(store));
    }
  } catch {
    // ignore storage failures
  }
}

// 指定ラウンド・ホールの地点を返す。15分を過ぎていればその場で消して null。
function getHoleInflight(roundId: string, holeNumber: number): DmInflightEntry | null {
  const store = readDmInflightStore();
  if (!store || store.roundId !== roundId) return null;
  const entry = store.holes[String(holeNumber)];
  if (!entry) return null;
  if (isInflightExpired(entry.startedAt)) {
    delete store.holes[String(holeNumber)];
    writeDmInflightStore(store);
    return null;
  }
  return entry;
}

// 別ラウンドのデータが残っていれば捨ててから書く（保持するのは常に1ラウンド分）。
function saveHoleInflight(roundId: string, holeNumber: number, entry: DmInflightEntry): void {
  const store = readDmInflightStore();
  const holes = store && store.roundId === roundId ? store.holes : {};
  holes[String(holeNumber)] = entry;
  writeDmInflightStore({ version: DM_INFLIGHT_VERSION, roundId, holes });
}

function clearHoleInflight(roundId: string, holeNumber: number): void {
  const store = readDmInflightStore();
  if (!store || store.roundId !== roundId) return;
  delete store.holes[String(holeNumber)];
  writeDmInflightStore(store);
}

// 「終了処理中」の印を付け外しする。
function setHoleInflightEnding(roundId: string, holeNumber: number, ending: boolean): void {
  const store = readDmInflightStore();
  const entry = store?.roundId === roundId ? store.holes[String(holeNumber)] : undefined;
  if (!store || !entry) return;
  entry.ending = ending;
  writeDmInflightStore(store);
}

// 起動時の掃除：別ラウンドのデータ、15分を過ぎた地点、終了処理中のまま残った地点を
// まとめて消す。終了処理中のものがあれば（＝保存できなかった）、最も新しいものを返す。
function pruneDmInflight(roundId: string): DmInflightEntry | null {
  const store = readDmInflightStore();
  if (!store) return null;
  if (store.roundId !== roundId) {
    clearDmInflight();
    return null;
  }
  let ended: DmInflightEntry | null = null;
  for (const [holeNumber, entry] of Object.entries(store.holes)) {
    if (entry.ending && (!ended || entry.startedAt > ended.startedAt)) ended = entry;
    if (entry.ending || isInflightExpired(entry.startedAt)) delete store.holes[holeNumber];
  }
  writeDmInflightStore(store);
  return ended;
}

// 全ホール分を消す（ラウンド終了時など）。
function clearDmInflight(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(DM_INFLIGHT_KEY);
  } catch {
    // ignore storage failures
  }
}

// Symbols point to where the wind is blowing TO (not where it comes from).
// e.g. 北 (wind from north) → ↓ (blows south).
const WIND_ARROWS: Record<string, string> = {
  "北": "↓", "北東": "↙", "東": "←", "南東": "↖",
  "南": "↑", "南西": "↗", "西": "→", "北西": "↘",
};

// Direction text → compass degrees (wind FROM this direction)
const DIR_DEG: Record<string, number> = {
  "北": 0, "北東": 45, "東": 90, "南東": 135,
  "南": 180, "南西": 225, "西": 270, "北西": 315,
};

// Approximate m/s mid-value for each wind speed label
const SPEED_MS: Record<string, string> = {
  "無風": "1 m/s", "微風": "5 m/s", "普通": "9 m/s", "強風": "13 m/s",
};

function WindCompassSection({
  windDirection, windSpeed, visible, onToggle,
}: {
  windDirection?: string | null;
  windSpeed?: string | null;
  visible: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="space-y-2">
      {/* Toggle row */}
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-1.5 text-sm text-sky-600">
          <span className="text-base">{windDirection ? WIND_ARROWS[windDirection] ?? "🧭" : "🧭"}</span>
          <span className="text-sky-400 text-xs">{windSpeed ?? "—"}</span>
        </div>
        <button
          onClick={onToggle}
          className={`text-xs font-semibold px-3 py-1 rounded-full border transition-colors ${
            visible
              ? "bg-sky-100 border-sky-300 text-sky-700"
              : "bg-gray-100 border-gray-200 text-gray-500"
          }`}
        >
          🧭 {visible ? "OFF" : "ON"}
        </button>
      </div>

      {/* Compass */}
      {visible && <WindCompass windDirection={windDirection} windSpeed={windSpeed} />}
    </div>
  );
}

function WindCompass({
  windDirection, windSpeed,
}: {
  windDirection?: string | null;
  windSpeed?: string | null;
}) {
  const deg       = windDirection ? (DIR_DEG[windDirection] ?? 0) : 0;
  const speedText = windSpeed ? (SPEED_MS[windSpeed] ?? windSpeed) : null;
  // SVG constants
  const cx = 100, cy = 100, r = 80;

  return (
    <div className="flex flex-col items-center gap-1 w-[62vw] max-w-[240px] mx-auto">
      <svg viewBox="0 0 200 200" className="w-full">
        {/* Outer ring */}
        <circle cx={cx} cy={cy} r={r} fill="none" stroke="#bae6fd" strokeWidth="1.5" />
        {/* Inner ring */}
        <circle cx={cx} cy={cy} r={r * 0.4} fill="none" stroke="#e0f2fe" strokeWidth="1" strokeDasharray="3 3" />
        {/* Crosshair — horizontal */}
        <line x1={cx - r} y1={cy} x2={cx + r} y2={cy}
              stroke="#7dd3fc" strokeWidth="1" strokeDasharray="5 4" />
        {/* Crosshair — vertical */}
        <line x1={cx} y1={cy - r} x2={cx} y2={cy + r}
              stroke="#7dd3fc" strokeWidth="1" strokeDasharray="5 4" />
        {/* Cardinal labels */}
        <text x={cx}      y={cy - r - 7}  textAnchor="middle" fontSize="13" fill="#0ea5e9" fontWeight="700">北</text>
        <text x={cx}      y={cy + r + 17} textAnchor="middle" fontSize="13" fill="#0ea5e9" fontWeight="700">南</text>
        <text x={cx + r + 13} y={cy + 5}  textAnchor="middle" fontSize="13" fill="#0ea5e9" fontWeight="700">東</text>
        <text x={cx - r - 13} y={cy + 5}  textAnchor="middle" fontSize="13" fill="#0ea5e9" fontWeight="700">西</text>
        {/* Rotating wind arrow group — rotated by deg+180 so the arrowhead points to
            where the wind is blowing TO (not where it comes from). */}
        <g transform={`rotate(${(deg + 180) % 360} ${cx} ${cy})`}>
          {/* Shaft */}
          <line x1={cx} y1={cy + 48} x2={cx} y2={cy - 52}
                stroke="#0284c7" strokeWidth="3" strokeLinecap="round" />
          {/* Arrowhead (= wind destination direction after rotation) */}
          <polygon
            points={`${cx},${cy - 66} ${cx - 9},${cy - 50} ${cx + 9},${cy - 50}`}
            fill="#0284c7"
          />
          {/* Tail feathers */}
          <line x1={cx - 9} y1={cy + 48} x2={cx} y2={cy + 34}
                stroke="#0284c7" strokeWidth="2.5" strokeLinecap="round" />
          <line x1={cx + 9} y1={cy + 48} x2={cx} y2={cy + 34}
                stroke="#0284c7" strokeWidth="2.5" strokeLinecap="round" />
        </g>
        {/* Center dot */}
        <circle cx={cx} cy={cy} r={4} fill="#0284c7" />
      </svg>

      {/* Speed label */}
      {speedText && (
        <p className="text-sky-600 text-sm font-semibold tabular-nums">{speedText}</p>
      )}
    </div>
  );
}

// ── Round end confirmation screen ───────────────────────────────────

function RoundEndScreen({ onConfirm, confirming }: { onConfirm: () => void; confirming?: boolean }) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center p-6 bg-gradient-to-b from-green-50 to-white">
      <div className="flex flex-col items-center gap-5 max-w-sm w-full">
        <img
          src="/characters/ai.png"
          alt={isAiApiEnabled() ? "AIキャディ" : "キャディ"}
          className="w-28 h-28 object-contain drop-shadow-md"
        />
        <div className="bg-white border border-green-200 rounded-2xl p-5 shadow-sm text-center space-y-1">
          <p className="text-green-800 text-xl leading-relaxed">
            今日はお疲れ様でした。ディボット跡やバンカーの足跡、グリーン上でのボールマークの修復、ありがとうございました！
          </p>
        </div>
        <p className="text-green-500 text-lg text-center">
          GPS機能とゴルフ場データとの接続を終了します。
        </p>
        <button
          onClick={onConfirm}
          disabled={confirming}
          className="w-full py-4 rounded-2xl bg-green-600 hover:bg-green-700 active:bg-green-800 text-white text-base font-bold transition-colors shadow-md disabled:opacity-60"
        >
          {confirming ? "集計中..." : "ラウンド終了"}
        </button>
      </div>
    </div>
  );
}

// ── Final round-end confirmation modal (full 18H + OUT/IN/TOTAL) ─────

function FinalConfirmModal({
  holes, startHole, courseHoles, onConfirm, onCancel,
}: {
  holes: Hole[];
  startHole: number;
  courseHoles?: { hole_number: number; par: number }[];
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const playOrder = Array.from({ length: 18 }, (_, i) => ((startHole - 1 + i) % 18) + 1);
  const holeMap = Object.fromEntries(holes.map((h) => [h.hole_number, h]));
  const outOrder = playOrder.slice(0, 9);
  const inOrder  = playOrder.slice(9);

  function parOf(n: number): number | null {
    return holeMap[n]?.par ?? courseHoles?.find((c) => c.hole_number === n)?.par ?? null;
  }

  const sumP   = (nums: number[]) => nums.reduce((s, n) => s + (parOf(n) ?? 0), 0);
  const sumScr = (nums: number[]) => nums.reduce((s, n) => s + (holeMap[n]?.score ?? 0), 0);
  const sumPtt = (nums: number[]) => nums.reduce((s, n) => s + (holeMap[n]?.putts ?? 0), 0);

  const outP = sumP(outOrder), outScore = sumScr(outOrder), outPutts = sumPtt(outOrder);
  const inP  = sumP(inOrder),  inScore  = sumScr(inOrder),  inPutts  = sumPtt(inOrder);
  const totalP = outP + inP, totalScore = outScore + inScore, totalPutts = outPutts + inPutts;

  const missing = playOrder.filter((n) => holeMap[n]?.score == null);

  function holeRow(n: number) {
    const hole = holeMap[n];
    const par = parOf(n);
    const score = hole?.score ?? null;
    const putts = hole?.putts ?? null;
    const isMissing = score == null;
    return (
      <tr key={n} className={`border-b border-gray-100 ${isMissing ? "bg-amber-50" : ""}`}>
        <td className="py-1 px-2 text-left text-gray-700 font-medium tabular-nums">{n}</td>
        <td className="py-1 px-2 text-center text-gray-500 tabular-nums">{par ?? "-"}</td>
        <td className={`py-1 px-2 text-center tabular-nums font-medium ${isMissing ? "text-amber-700" : "text-gray-800"}`}>
          {score ?? "—"}
        </td>
        <td className="py-1 px-2 text-center text-gray-500 tabular-nums">{putts ?? "—"}</td>
      </tr>
    );
  }

  function sumRow(label: string, p: number, s: number, pt: number, emphasize = false) {
    const trCls = emphasize
      ? "border-t-2 border-b-2 border-gray-400 bg-gray-200"
      : "border-b-2 border-gray-300 bg-gray-100";
    return (
      <tr key={label} className={`${trCls} font-bold`}>
        <td className="py-1.5 px-2 text-left text-gray-700">{label}</td>
        <td className="py-1.5 px-2 text-center text-gray-700 tabular-nums">{p || "-"}</td>
        <td className="py-1.5 px-2 text-center text-gray-900 tabular-nums">{s || "-"}</td>
        <td className="py-1.5 px-2 text-center text-gray-700 tabular-nums">{pt || "-"}</td>
      </tr>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-white rounded-2xl max-w-md w-full max-h-[90vh] flex flex-col shadow-xl">
        <div className="p-5 pb-3 border-b border-gray-100 text-center space-y-1">
          <h2 className="text-xl font-bold text-red-700">🏁 ラウンド終了確認</h2>
          <p className="text-base text-gray-600 leading-relaxed">
            この内容で終了しますか？修正があれば戻って修正してください。
          </p>
          {missing.length > 0 && (
            <p className="text-base text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 mt-2 leading-relaxed">
              ⚠️ 未入力ホールがあります（{missing.map((n) => `${n}H`).join("、")}）
            </p>
          )}
        </div>

        <div className="overflow-y-auto flex-1 px-3 pb-2">
          <table className="w-full text-lg">
            <thead className="sticky top-0 bg-white z-10">
              <tr className="text-gray-400 text-base border-b border-gray-200">
                <th className="py-1.5 px-2 text-left font-medium">H</th>
                <th className="py-1.5 px-2 text-center font-medium">P</th>
                <th className="py-1.5 px-2 text-center font-medium">打</th>
                <th className="py-1.5 px-2 text-center font-medium">パ</th>
              </tr>
            </thead>
            <tbody>
              {outOrder.map(holeRow)}
              {sumRow("OUT", outP, outScore, outPutts)}
              {inOrder.map(holeRow)}
              {sumRow("IN", inP, inScore, inPutts)}
              {sumRow("TOTAL", totalP, totalScore, totalPutts, true)}
            </tbody>
          </table>
        </div>

        <div className="p-4 pt-3 border-t border-gray-100 flex gap-2">
          <button
            onClick={onCancel}
            className="flex-1 py-3 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700
                       text-lg font-bold transition-colors"
          >
            戻って修正する
          </button>
          <button
            onClick={onConfirm}
            className="flex-1 py-3 rounded-xl bg-red-600 hover:bg-red-700 active:bg-red-800
                       text-white text-lg font-bold transition-colors"
          >
            この内容で終了する
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Beta-period completion modal (shown while NEXT_PUBLIC_BETA_MODE=true) ─

function BetaCompleteModal({ onClose }: { onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-white rounded-2xl max-w-sm w-full p-6 space-y-4 shadow-xl">
        <div className="text-center space-y-2">
          <span className="text-4xl">🎉</span>
          <h2 className="text-lg font-bold text-green-800">お疲れさまでした！</h2>
        </div>
        <p className="text-sm text-gray-700 leading-relaxed text-center whitespace-pre-line">
          {`現在はテスト期間中です。
課金は不要で、ラウンドデータは
そのまま保存されました。

引き続きご自由にお試しください。`}
        </p>
        <Link
          href="/history"
          onClick={onClose}
          className="block w-full text-center py-3 rounded-xl bg-green-600 hover:bg-green-700 active:bg-green-800
                     text-white text-sm font-bold transition-colors"
        >
          スタッツを見る
        </Link>
      </div>
    </div>
  );
}

// ── Round complete ──────────────────────────────────────────────────

function RoundComplete({
  roundId, holes, totalScore, totalPar, mode, handicapDiff,
  pastView = false, onUpdateHole, avgDriverYards = null, maxDriverYards = null,
}: {
  roundId: string;
  holes: Hole[];
  totalScore: number;
  totalPar: number;
  mode: "shot" | "score";
  handicapDiff?: number | null;
  pastView?: boolean;
  onUpdateHole?: (holeId: string, update: Partial<Hole>) => Promise<void>;
  avgDriverYards?: number | null;
  maxDriverYards?: number | null;
}) {
  const diff       = totalScore - totalPar;
  const totalPutts = holes.reduce((s, h) => s + (h.putts ?? 0), 0);
  const out        = holes.slice(0, 9).reduce((s, h) => s + (h.score ?? 0), 0);
  const outPutts   = holes.slice(0, 9).reduce((s, h) => s + (h.putts ?? 0), 0);
  const outPar     = holes.slice(0, 9).reduce((s, h) => s + h.par, 0);
  const inn        = holes.slice(9).reduce((s, h)  => s + (h.score ?? 0), 0);
  const innPutts   = holes.slice(9).reduce((s, h)  => s + (h.putts ?? 0), 0);
  const innPar     = holes.slice(9).reduce((s, h)  => s + h.par, 0);

  // FWキープ率：分母は par4以上・fairway_result 入力済みのホールのみ。
  // left / right は上部サマリーの「左n・右n」表示用。
  function fairwayCounts(slice: Hole[]) {
    const eligible = slice.filter((h) => h.par >= 4 && h.fairway_result != null);
    const kept  = eligible.filter((h) => h.fairway_result === "hit").length;
    const left  = eligible.filter((h) => h.fairway_result === "left").length;
    const right = eligible.filter((h) => h.fairway_result === "right").length;
    return { kept, left, right, input: eligible.length };
  }
  const totalFairway = fairwayCounts(holes);
  const fairwayRate  = totalFairway.input > 0
    ? Math.round((totalFairway.kept / totalFairway.input) * 100)
    : null;

  // パーオン率：「打数 − パット数 ≦ パー − 2」でパーオン。
  // パー・打数・パットのどれかが未入力（null）のホールは分子・分母とも除外。
  // 0パット（チップイン）は有効な値として判定に含める。
  const girEligible = holes.filter(
    (h) => h.par != null && h.score != null && h.putts != null,
  );
  const girHit = girEligible.filter(
    (h) => (h.score as number) - (h.putts as number) <= h.par - 2,
  ).length;
  const girRate = girEligible.length > 0
    ? Math.round((girHit / girEligible.length) * 100)
    : null;

  // ラウンド分析（📊）。データ不足なら null で欄ごと非表示。
  const analysis = analyzeRound(holes);

  // ── スコアフォト（/round/[id]/share）への導線 ────────────────────────
  // スコアフォト画面は DB から読み直して画像を作るため、このラウンドの記録が
  // 端末に未送信のまま残っている間はボタンを出さない（送信完了後にだけ表示）。
  // 未送信がある間は5秒ごと＋オンライン復帰時に再確認する（送信自体は OfflineSync が行う）。
  const router = useRouter();
  const [photoReady, setPhotoReady] = useState<"checking" | "pending" | "ready">("checking");
  const shotIdsKey = holes.flatMap((h) => h.shots.map((s) => s.id)).join(",");
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const shotIds = shotIdsKey ? shotIdsKey.split(",") : [];
    async function check() {
      const pending = await hasPendingForRound(roundId, shotIds);
      if (cancelled) return;
      setPhotoReady(pending ? "pending" : "ready");
      if (pending) timer = window.setTimeout(check, 5000);
    }
    const onOnline = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      void check();
    };
    void check();
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener("online", onOnline);
    };
  }, [roundId, shotIdsKey]);

  function openScorePhoto() {
    // 今の画面を「過去ラウンド表示」に置き換えてから移動する。スコアフォト画面から
    // 端末の戻る操作で帰っても、終了確認画面やプレー画面ではなく結果画面が出るようにするため。
    window.history.replaceState(window.history.state, "", `/round/${roundId}?view=past`);
    router.push(`/round/${roundId}/share`);
  }

  const isEditable = pastView && mode === "score" && !!onUpdateHole;
  // FW編集だけは mode を問わない（shotモードのラウンドも過去表示から直せるように）。
  const isFairwayEditable = pastView && !!onUpdateHole;

  // FW編集シート：par4以上のホール行タップで開く。表示中の値は holes から引き直すので
  // 保存後（handleUpdateHole が holes を更新）の選択状態もそのまま反映される。
  const [fairwaySheetHoleId, setFairwaySheetHoleId] = useState<string | null>(null);
  const fairwaySheetHole = holes.find((h) => h.id === fairwaySheetHoleId) ?? null;

  function openFairwaySheet(hole: Hole) {
    if (!isFairwayEditable || hole.par < 4) return;
    setFairwaySheetHoleId(hole.id);
  }

  // CompactScoreEntry と同じく、選択中のボタンを再度押すと未入力に戻す。
  async function selectFairway(hole: Hole, value: FairwayResult) {
    if (!onUpdateHole) return;
    const next = hole.fairway_result === value ? null : value;
    await onUpdateHole(hole.id, { fairway_result: next });
  }

  // ── Inline edit state（セルタップ → input → blur で保存） ─────────────
  // スコアは「総打数（計）」と「パット」を人が直接入力する方式。ショット数は
  // 表示も保存もしない（score から putts を引いた逆算値を並べても、ユーザーが
  // 入力した値ではないため）。
  type EditField = "par" | "score" | "putts";
  const [editing, setEditing] = useState<{ holeId: string; field: EditField } | null>(null);
  const [editValue, setEditValue] = useState("");

  function startEdit(hole: Hole, field: EditField) {
    let current: number | null;
    if (field === "par") current = hole.par;
    else if (field === "putts") current = hole.putts;
    else current = hole.score;
    setEditValue(current != null ? String(current) : "");
    setEditing({ holeId: hole.id, field });
  }

  // 許容範囲は holes の CHECK 制約に合わせる（par 3〜7 / score 1〜99 / putts 0〜99）。
  // 「計」は編集可能になったため、制約違反の値で UPDATE が黙って失敗しないよう
  // 列ごとに範囲を持たせる。
  const EDIT_RANGE: Record<EditField, { min: number; max: number }> = {
    par:   { min: 3, max: 7 },
    score: { min: 1, max: 99 },
    putts: { min: 0, max: 99 },
  };

  async function commitEdit() {
    const e = editing;
    setEditing(null);
    if (!e || !onUpdateHole) return;
    const hole = holes.find((h) => h.id === e.holeId);
    if (!hole) return;
    const trimmed = editValue.trim();
    if (trimmed === "") return;
    const num = parseInt(trimmed, 10);
    const range = EDIT_RANGE[e.field];
    if (isNaN(num) || num < range.min || num > range.max) return;

    let update: Partial<Hole>;
    if (e.field === "par") {
      if (num === hole.par) return;
      update = { par: num };
    } else if (e.field === "putts") {
      // putts のみ更新。総打数は score が直接持つため連動させない
      // （「5打のうち2パット」で計は5のまま）。
      if (num === hole.putts) return;
      update = { putts: num };
    } else {
      // 「計」＝総打数。入力値をそのまま score に保存する。
      if (num === hole.score) return;
      update = { score: num };
    }
    await onUpdateHole(hole.id, update);
  }

  function ScoreBadge({ score, par }: { score: number | null; par: number }) {
    // FW列追加でスペースが増えたため w-7/text-base から縮小（OUT/IN横並びが
    // スマホ幅で崩れないようにするための調整）。
    const box = "inline-flex items-center justify-center w-6 h-6 font-bold tabular-nums text-sm";
    if (score == null) return <span className={`${box} text-gray-400`}>—</span>;
    // 〇□囲みは廃止。計の数字をパーとの差で色分け（金/赤/黒/青/濃青）。
    return <span className={box} style={{ color: getScoreColor(score, par) }}>{score}</span>;
  }

  function EditableCell({
    hole, field, displayValue, baseClass,
  }: {
    hole: Hole;
    field: EditField;
    displayValue: React.ReactNode;
    baseClass: string;
  }) {
    const isThisEditing = editing?.holeId === hole.id && editing?.field === field;
    // セル編集は行タップ（FW編集シート）より優先。クリックを行へ伝播させない。
    if (isThisEditing) {
      return (
        <td className="py-0.5 text-center" onClick={(ev) => ev.stopPropagation()}>
          <input
            type="number"
            inputMode="numeric"
            autoFocus
            value={editValue}
            onChange={(ev) => setEditValue(ev.target.value)}
            onBlur={commitEdit}
            onKeyDown={(ev) => {
              if (ev.key === "Enter") (ev.currentTarget as HTMLInputElement).blur();
              if (ev.key === "Escape") setEditing(null);
            }}
            className="w-10 text-center text-[11px] tabular-nums border border-green-400 rounded outline-none px-0.5 py-0.5"
          />
        </td>
      );
    }
    if (!isEditable) {
      return <td className={baseClass}>{displayValue}</td>;
    }
    return (
      <td className={baseClass}>
        <button
          type="button"
          onClick={(ev) => { ev.stopPropagation(); startEdit(hole, field); }}
          className="w-full rounded hover:bg-green-50 active:bg-green-100"
        >
          {displayValue}
        </button>
      </td>
    );
  }

  function ScoreColumn({
    label, slice, pSum, sSum, ptSum,
  }: {
    label: string;
    slice: Hole[];
    pSum: number;
    sSum: number;
    ptSum: number;
  }) {
    return (
      <div>
        <p className="text-center text-[11px] font-bold text-green-700 mb-1">{label}</p>
        {/* 5列目（旧FW列→現・結果列）につき text-[11px]→[10px] / header [10px]→[9px] に縮小し、
            OUT/IN横並び（grid-cols-2）がスマホ幅で崩れないようにしている。 */}
        <table className="w-full text-[10px] tabular-nums">
          <thead>
            <tr className="text-green-500 text-[9px] border-b border-green-100">
              <th className="text-left py-0.5">H</th>
              <th className="text-center py-0.5">Par</th>
              <th className="text-center py-0.5">計</th>
              <th className="text-center py-0.5">パ</th>
              <th className="text-center py-0.5">結果</th>
            </tr>
          </thead>
          <tbody>
            {slice.map((hole) => {
              // par4以上は行タップで FW 編集シートを開く（セル編集ボタンは stopPropagation 済み）。
              const rowTappable = isFairwayEditable && hole.par >= 4;
              return (
              <tr
                key={hole.id}
                onClick={rowTappable ? () => openFairwaySheet(hole) : undefined}
                className={`border-b border-green-50${rowTappable ? " cursor-pointer active:bg-green-100" : ""}`}
              >
                <td className="py-1 text-green-700 font-medium">{hole.hole_number}</td>
                <EditableCell
                  hole={hole} field="par"
                  displayValue={hole.par}
                  baseClass="py-1 text-center text-green-500"
                />
                <EditableCell
                  hole={hole} field="score"
                  displayValue={<ScoreBadge score={hole.score} par={hole.par} />}
                  baseClass="py-1 text-center"
                />
                <EditableCell
                  hole={hole} field="putts"
                  displayValue={hole.putts ?? "—"}
                  baseClass="py-1 text-center text-green-500"
                />
                <td
                  className="py-1 text-center font-bold"
                  style={{ color: getScoreColor(hole.score, hole.par) }}
                >
                  {getScoreSymbol(hole.score, hole.par)}
                </td>
              </tr>
              );
            })}
            <tr className="border-t-2 border-green-200 bg-green-50 font-bold text-green-700">
              <td className="py-1 text-left">{label}</td>
              <td className="py-1 text-center">{pSum || "—"}</td>
              <td className="py-1 text-center">{sSum || "—"}</td>
              <td className="py-1 text-center">{ptSum || "—"}</td>
              <td className="py-1 text-center"></td>
            </tr>
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="bg-green-600 text-white rounded-2xl p-4 text-center">
        <p className="text-sm opacity-80">ラウンド完了</p>
        <p className="mt-0.5 flex items-baseline justify-center tabular-nums">
          <span className="text-5xl font-bold">{totalScore}</span>
          <span className="text-2xl font-normal opacity-80 ml-2">/ {totalPutts}P</span>
          <span className="text-2xl font-normal opacity-90 ml-3">
            {diff === 0 ? "イーブン" : diff > 0 ? `+${diff}` : `${diff}`}
          </span>
        </p>
        {holes.length === 18 && (
          <p className="text-sm opacity-70 mt-1">
            OUT {out} / {outPutts}P　IN {inn} / {innPutts}P
          </p>
        )}
        {(avgDriverYards != null || maxDriverYards != null) && (
          <p className="text-sm opacity-70 mt-1">
            🏌️ ドライバー
            {avgDriverYards != null && <span className="ml-1">平均 {avgDriverYards}y</span>}
            {avgDriverYards != null && maxDriverYards != null && <span className="mx-1">/</span>}
            {maxDriverYards != null && <span>最長 {maxDriverYards}y</span>}
          </p>
        )}
        {fairwayRate != null && (
          <p className="text-sm opacity-70 mt-1">
            ⛳ FWキープ {totalFairway.kept}/{totalFairway.input}（{fairwayRate}%）
            <span className="ml-1">左{totalFairway.left}・右{totalFairway.right}</span>
          </p>
        )}
        {girRate != null && (
          <p className="text-sm opacity-70 mt-1">
            🎯 パーオン {girHit}/{girEligible.length}（{girRate}%）
          </p>
        )}
      </div>

      {handicapDiff != null && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 text-center space-y-1">
          <p className="text-xs text-amber-600 font-medium">ハンディキャップ差分（参考）</p>
          <p className="text-3xl font-bold tabular-nums text-amber-800">{handicapDiff}</p>
          <p className="text-xs text-amber-500">
            JGA方式に準じた計算です。公式ハンディキャップではありません。
          </p>
        </div>
      )}

      {/* Scorecard — OUT/IN side-by-side (golf standard format) */}
      <div className="card">
        {isEditable ? (
          <p className="text-[10px] text-green-500 text-center mb-2">
            📝 数字タップで修正・ホール行タップでFW編集
          </p>
        ) : isFairwayEditable ? (
          <p className="text-[10px] text-green-500 text-center mb-2">
            📝 ホール行をタップでFWを編集できます
          </p>
        ) : null}
        {holes.length > 9 ? (
          <div className="grid grid-cols-2">
            <div className="pr-2">
              <ScoreColumn
                label="OUT" slice={holes.slice(0, 9)} pSum={outPar} sSum={out} ptSum={outPutts}
              />
            </div>
            <div className="pl-2 border-l border-green-100">
              <ScoreColumn
                label="IN" slice={holes.slice(9)} pSum={innPar} sSum={inn} ptSum={innPutts}
              />
            </div>
          </div>
        ) : (
          <ScoreColumn
            label="OUT" slice={holes} pSum={outPar} sSum={out} ptSum={outPutts}
          />
        )}
        {/* 凡例：記号（getScoreSymbol）を getScoreColor の色・太字で表示。3項目ずつ2行に固定。 */}
        <div className="text-[11px] text-gray-600 text-center mt-2 leading-relaxed">
          {[SCORE_LEGEND.slice(0, 3), SCORE_LEGEND.slice(3)].map((row, r) => (
            <p key={r}>
              {row.map((item) => (
                <span key={item.label} className="inline-block whitespace-nowrap mx-1.5">
                  <span style={{ color: item.color }} className="font-bold">{item.symbol}</span>
                  {" "}{item.label}
                </span>
              ))}
            </p>
          ))}
        </div>
      </div>

      {/* ラウンド分析：FWキープ・パーオン・3パットから問題点を1つ選び定型文で助言。
          判定に必要なデータが足りないとき（analysis が null）は表示しない。 */}
      {analysis && (
        <div className="card space-y-1">
          <h3 className="text-sm font-bold text-green-800">📊 ラウンド分析</h3>
          {analysis.basis && (
            <p className="text-xs text-green-600">{analysis.basis}</p>
          )}
          <p className="text-sm text-gray-800 leading-relaxed">{analysis.advice}</p>
        </div>
      )}

      {/* スコアフォト導線：このラウンドの記録がDBへ送信済みのときだけ押せる。 */}
      {photoReady === "ready" ? (
        <button
          type="button"
          onClick={openScorePhoto}
          className="w-full py-3 rounded-xl bg-pink-600 hover:bg-pink-700 active:bg-pink-800
                     text-white text-sm font-bold transition-colors"
        >
          📸 スコアフォトを作る
        </button>
      ) : photoReady === "pending" ? (
        <p className="text-xs text-center text-gray-500">
          📡 未送信の記録があります。送信が終わると「スコアフォトを作る」が表示されます
        </p>
      ) : null}

      {fairwaySheetHole && (
        <FairwayEditSheet
          hole={fairwaySheetHole}
          onSelect={(value) => selectFairway(fairwaySheetHole, value)}
          onClose={() => setFairwaySheetHoleId(null)}
        />
      )}
    </div>
  );
}

// 完了画面スコアカードの凡例。色は getScoreColor、記号は getScoreSymbol と一致させる。
const SCORE_LEGEND: { color: string; symbol: string; label: string }[] = [
  { color: "#FFD700", symbol: "◎",  label: "イーグル以上" },
  { color: "#E53935", symbol: "○",  label: "バーディー" },
  { color: "#000000", symbol: "－", label: "パー" },
  { color: "#1E88E5", symbol: "△",  label: "ボギー" },
  { color: "#1A237E", symbol: "□",  label: "ダブルボギー" },
  { color: "#1A237E", symbol: "+3", label: "トリプル以上" },
];

// ── FairwayEditSheet: 過去ラウンドのホール行タップで開く FW 編集 ─────────
// ボタン構成は CompactScoreEntry と同じ FAIRWAY_ENTRY_OPTIONS。選択中を再押下で未入力に戻す
// （その判定は呼び出し側の selectFairway）。外側タップ or 閉じるボタンで閉じる。
function FairwayEditSheet({
  hole, onSelect, onClose,
}: {
  hole: Hole;
  onSelect: (value: FairwayResult) => void;
  onClose: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 px-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm bg-white rounded-2xl shadow-xl p-4 space-y-3"
        onClick={(ev) => ev.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <p className="text-sm font-bold text-green-800">
            {hole.hole_number}番ホール（Par{hole.par}）のFW
          </p>
          <button
            type="button"
            onClick={onClose}
            aria-label="閉じる"
            className="w-8 h-8 rounded-full text-green-600 hover:bg-green-50 active:bg-green-100 text-lg leading-none"
          >
            ×
          </button>
        </div>
        <div className="grid grid-cols-3 gap-2">
          {FAIRWAY_ENTRY_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => onSelect(opt.value)}
              className={`h-10 rounded-lg border-2 text-sm font-bold transition-colors active:scale-95 ${
                hole.fairway_result === opt.value
                  ? "bg-green-600 border-green-600 text-white"
                  : "bg-white border-green-200 text-green-600 hover:bg-green-50"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <p className="text-[10px] text-gray-500 text-center">選択中のボタンをもう一度押すと未入力に戻ります</p>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────
// Step 2-1 unified-UI subcomponents (single-screen layout)
// ─────────────────────────────────────────────────────────────────────

// ── ScoreTable: 4-row × 18-col + end-round cell ─────────────────────

function ScoreTable({
  holes, startHole, courseHoles, currentHoleNumber, onSelectHole, onEndRound,
}: {
  holes: Hole[];
  startHole: number;
  courseHoles?: { hole_number: number; par: number }[];
  currentHoleNumber: number;
  onSelectHole: (n: number) => void;
  onEndRound: () => void;
}) {
  const playOrder = Array.from({ length: 18 }, (_, i) => ((startHole - 1 + i) % 18) + 1);
  const holeMap = Object.fromEntries(holes.map((h) => [h.hole_number, h]));
  const colRefs = useRef<Record<number, HTMLButtonElement | null>>({});

  useEffect(() => {
    colRefs.current[currentHoleNumber]?.scrollIntoView({
      behavior: "smooth", block: "nearest", inline: "center",
    });
  }, [currentHoleNumber]);

  function cellCls(n: number, row: "H" | "P" | "score" | "putts") {
    const active = n === currentHoleNumber;
    if (!active) {
      if (row === "H") return "bg-green-50 text-green-700 font-bold";
      if (row === "P") return "bg-white text-green-500";
      return "bg-white text-green-700";
    }
    if (row === "H") return "bg-green-600 text-white font-bold";
    return "bg-green-100 text-green-800 font-bold";
  }

  function holeCol(n: number) {
    const hole = holeMap[n] as Hole | undefined;
    const par = hole?.par ?? courseHoles?.find((c) => c.hole_number === n)?.par ?? null;
    const scoreTxt = hole?.score != null ? String(hole.score) : "";
    const puttsTxt = hole?.putts != null ? String(hole.putts) : "";
    return (
      <button
        key={n}
        ref={(el) => { colRefs.current[n] = el; }}
        onClick={() => onSelectHole(n)}
        className="flex flex-col gap-0.5 active:scale-95 transition-transform"
      >
        <div className={`w-12 h-10 rounded-t-md flex items-center justify-center text-xl tabular-nums ${cellCls(n, "H")}`}>
          {n}
        </div>
        <div className={`w-12 h-10 flex items-center justify-center text-xl tabular-nums ${cellCls(n, "P")}`}>
          {par ?? "-"}
        </div>
        {/* 「打」セル: 完了画面スコアカードと同じ getScoreColor でパー差により色分け。
            スコア未入力のセルは従来どおり無色（inline style を当てない）。 */}
        <div
          className={`w-12 h-10 flex items-center justify-center text-xl tabular-nums ${cellCls(n, "score")}`}
          style={hole?.score != null && par != null ? { color: getScoreColor(hole.score, par) } : undefined}
        >
          {scoreTxt}
        </div>
        <div className={`w-12 h-10 rounded-b-md flex items-center justify-center text-xl tabular-nums ${cellCls(n, "putts")}`}>
          {puttsTxt}
        </div>
      </button>
    );
  }

  function summaryCol(label: string, nums: number[]) {
    const parSum = nums.reduce((s, n) => {
      const par = holeMap[n]?.par ?? courseHoles?.find((c) => c.hole_number === n)?.par ?? null;
      return s + (par ?? 0);
    }, 0);
    const scoreSum = nums.reduce((s, n) => s + (holeMap[n]?.score ?? 0), 0);
    const puttsSum = nums.reduce((s, n) => s + (holeMap[n]?.putts ?? 0), 0);
    const cell = "w-16 h-10 flex items-center justify-center text-xl tabular-nums bg-gray-200 text-gray-700 font-bold";
    return (
      <div key={label} className="flex flex-col gap-0.5 ml-0.5">
        {/* TOTAL ラベルが w-16 に収まるよう text-base に抑制（text-xl だと "TOTAL" 5字が幅オーバー） */}
        <div className={`${cell} rounded-t-md !text-base`}>{label}</div>
        <div className={cell}>{parSum || ""}</div>
        <div className={cell}>{scoreSum || ""}</div>
        <div className={`${cell} rounded-b-md`}>{puttsSum || ""}</div>
      </div>
    );
  }

  return (
    <div className="overflow-x-auto -mx-4 px-4 sticky top-0 z-10 bg-white border-b border-green-100 py-1">
      <div className="flex items-stretch gap-0.5 min-w-max">
        {/* Row labels (sticky left) — h-10 leading-10 でセル高さと揃える */}
        <div className="flex flex-col gap-0.5 pr-1 text-base font-bold text-green-400 text-right">
          <div className="h-10 leading-10">H</div>
          <div className="h-10 leading-10">P</div>
          <div className="h-10 leading-10">打</div>
          <div className="h-10 leading-10">パ</div>
        </div>
        {/* First 9 hole columns + OUT summary */}
        {playOrder.slice(0, 9).map(holeCol)}
        {summaryCol("OUT", playOrder.slice(0, 9))}
        {/* Last 9 hole columns + IN summary */}
        {playOrder.slice(9).map(holeCol)}
        {summaryCol("IN", playOrder.slice(9))}
        {/* TOTAL summary (all 18 holes) */}
        {summaryCol("TOTAL", playOrder)}
        {/* End-round cell */}
        <button
          onClick={onEndRound}
          aria-label="ラウンドを終了する"
          className="ml-0.5 w-10 flex flex-col items-center justify-center
                     bg-red-600 hover:bg-red-700 active:bg-red-800 text-white
                     rounded-md font-bold transition-colors active:scale-95 shadow-sm"
        >
          <span className="text-lg leading-none">🏁</span>
          <span className="text-[10px] mt-0.5">終了</span>
        </button>
      </div>
    </div>
  );
}

// CompactCompass moved to ./CompactCompass.tsx

// ── IdleShotSection: collapsed-state entry + last-shot memo + club hint ──

function IdleShotSection({
  disabled, onStart, lastShot, error, onUndoLastShot, undoing, onChangeClub,
  cancelUndo, onUndoCancel,
}: {
  disabled: boolean;
  onStart: () => void;
  lastShot: LastShotMemo | null;
  error: string | null;
  onUndoLastShot: () => void;
  undoing: boolean;
  onChangeClub: (club: Club) => void;
  // 計測をキャンセルした直後（約10秒）だけ true。「元に戻す」で計測中に戻す。
  cancelUndo: boolean;
  onUndoCancel: () => void;
}) {
  // 番手の選択パネルの開閉。次の計測に入るとこのコンポーネントごと外れるため自然に閉じる。
  const [clubPickerOpen, setClubPickerOpen] = useState(false);
  // 取り消しの確認表示（誤タップ対策）。どのショットに対する確認かを shotId で持つことで、
  // 新しいショットを記録すると（lastShot が別の1件に変わると）自動的に閉じる。
  const [undoConfirmShotId, setUndoConfirmShotId] = useState<string | null>(null);
  const undoConfirmOpen = !!lastShot && undoConfirmShotId === lastShot.shotId;
  const clubLabel = lastShot?.club ? (CLUB_LABELS[lastShot.club as Club] ?? lastShot.club) : null;
  return (
    <div className="space-y-1.5">
      {error && (
        <p className="text-center text-lg text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          ⚠️ {error}
        </p>
      )}
      {/* 直前のショット＝保存済みの1件。「打った後」で自動保存になったため、
          ここに取り消し導線を置く（論理削除。物理削除はしない）。
          取り消しリンクは枠の右上に置き、残り距離カードから離す（保存直後の
          レイアウト切替で残り距離ボタンの位置に来て誤タップされたため）。
          押してもすぐ削除せず、枠内の確認で［取り消す］を押したときだけ削除する。 */}
      {lastShot && (
        <div className="rounded-xl bg-green-50 border border-green-200 px-3 py-2 space-y-1">
          {!undoConfirmOpen && (
            <div className="flex justify-end">
              <button
                onClick={() => setUndoConfirmShotId(lastShot.shotId)}
                disabled={undoing}
                className="text-base text-blue-600 hover:text-blue-800 underline
                           py-1 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                ↩ 直前の記録を取り消す
              </button>
            </div>
          )}
          <p className="text-center text-lg text-green-800 tabular-nums font-bold">
            ✅ 第{lastShot.shotNumber}打 {lastShot.distanceYards}ヤード（{lastShot.distanceMeters}m）を記録しました
          </p>
          {undoConfirmOpen && (
            <div className="rounded-lg bg-white border border-red-200 px-3 py-2 space-y-2">
              <p className="text-center text-lg text-red-700 tabular-nums font-bold">
                第{lastShot.shotNumber}打 {lastShot.distanceYards}ヤードを取り消しますか？
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={onUndoLastShot}
                  disabled={undoing}
                  className="py-3 rounded-lg text-base font-bold bg-red-600 hover:bg-red-700
                             active:bg-red-800 text-white transition-colors
                             disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {undoing ? "取り消し中..." : "取り消す"}
                </button>
                <button
                  onClick={() => setUndoConfirmShotId(null)}
                  disabled={undoing}
                  className="py-3 rounded-lg text-base font-bold bg-white border border-gray-300
                             text-gray-700 hover:bg-gray-50 transition-colors
                             disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  やめる
                </button>
              </div>
            </div>
          )}
          {/* 番手（パー4/5の第1打は自動で1W）。その場で付け替えられる。 */}
          {clubLabel && (
            <button
              onClick={() => setClubPickerOpen((v) => !v)}
              className={`block mx-auto text-base font-bold px-4 py-2 rounded-lg border transition-colors ${
                clubPickerOpen
                  ? "bg-green-700 border-green-700 text-white"
                  : "bg-white border-green-400 text-green-800 hover:bg-green-100"
              }`}
            >
              {clubLabel}{lastShot.clubAutoSet ? "（自動）" : ""}▸変更
            </button>
          )}
          {clubLabel && clubPickerOpen && (
            <div className="pt-1 pb-1 space-y-1.5">
              {[WOOD_CLUBS, UTIL_CLUBS, IRON_CLUBS, WEDGE_CLUBS].map((row, i) => (
                <div
                  key={i}
                  className="grid gap-1.5"
                  style={{ gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))` }}
                >
                  {row.map((c) => (
                    <button
                      key={c}
                      onClick={() => { setClubPickerOpen(false); onChangeClub(c); }}
                      className={`py-3 rounded-lg text-sm font-bold border transition-colors ${
                        lastShot.club === c
                          ? "bg-green-600 border-green-600 text-white"
                          : "bg-white border-green-200 text-green-800 hover:bg-green-50"
                      }`}
                    >
                      {CLUB_LABELS[c]}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {/* キャンセルの取り消し（誤タップ対策）。見た目は「直前の記録を取り消す」に合わせる。 */}
      {cancelUndo && (
        <div className="rounded-xl bg-green-50 border border-green-200 px-3 py-2 space-y-1">
          <p className="text-center text-lg text-green-800 font-bold">
            計測をキャンセルしました
          </p>
          <button
            onClick={onUndoCancel}
            className="block mx-auto text-base text-blue-600 hover:text-blue-800 underline py-1"
          >
            ↩ 元に戻す
          </button>
        </div>
      )}
      <button
        onClick={onStart}
        disabled={disabled}
        className="w-full py-4 rounded-2xl bg-green-600 hover:bg-green-700 active:bg-green-800
                   text-white font-bold text-lg shadow-md transition-colors active:scale-95
                   disabled:opacity-50 disabled:cursor-not-allowed"
      >
        ⛳ 飛距離を測る
      </button>
      <p className="text-center text-base text-gray-500 mt-2">
        パー4・パー5の第1打は自動で1W（ドライバー）として記録します。
        <br />
        番手は「スタッツ」画面で後から記録・変更できます
      </p>
    </div>
  );
}

// ── ActiveShotPanel: 2-step record flow (DM start → end で保存まで完了) ─
// 同伴者モード（guestMode）では同じ2ステップで距離だけを出し、保存はしない。

function ActiveShotPanel({
  hasCurrentHole, creating,
  started, resumed, dmEnd, dmDistance, dmLoading, shotCount, confirming, lastShot, guestMode,
  onShotStart, onShotEnd, onCancel,
}: {
  hasCurrentHole: boolean;
  creating: boolean;
  // 「打つ前」が済んだか。自分のショットは押した直後から、同伴者の計測は始点の確定後に true。
  started: boolean;
  resumed: boolean; // 復元した計測（前の計測の続き）か
  dmEnd: { lat: number; lng: number } | null;
  dmDistance: { yards: number; meters: number } | null;
  dmLoading: "idle" | "start" | "end";
  shotCount: number;
  confirming: boolean;
  lastShot: LastShotMemo | null;
  guestMode: boolean;
  onShotStart: () => void;
  onShotEnd: () => void;
  onCancel: () => void;
}) {
  const disabled = !hasCurrentHole || creating;

  const startDone = started;
  const endDone   = !!dmEnd;

  // 2s feedback panel — 「打った後」→ 自動保存の間に出る。Gated on `confirming`
  // alone — `lastShot` is used for display if present, with a safe fallback to
  // the in-flight values so the panel never collapses unexpectedly.
  if (confirming) {
    const shotNumber = lastShot?.shotNumber ?? shotCount + 1;
    const yards = lastShot?.distanceYards ?? dmDistance?.yards;
    const meters = lastShot?.distanceMeters ?? dmDistance?.meters;
    return (
      <div className="w-full py-5 rounded-2xl bg-gray-100 border-2 border-gray-200
                      text-center space-y-1.5 shadow-inner">
        <p className="text-xl font-bold text-gray-700">
          ✅ 第{shotNumber}打 記録しました
        </p>
        {yards != null && meters != null && (
          <p className="text-lg text-gray-600 tabular-nums">
            飛距離 {yards}ヤード（{meters}m）
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {/* 同伴者モードの明示（バナーは画面最上部にも出るが、
          手元のボタンのすぐ上でももう一度示して取り違えを防ぐ）。 */}
      {guestMode && (
        <p className="text-center text-base font-bold text-sky-700 bg-sky-50
                      border border-sky-200 rounded-xl px-3 py-2">
          👥 同伴者の計測中 — この計測は保存されません
        </p>
      )}

      {/* 打つ前: vivid green until tapped, then pale-green disabled ✅ */}
      <button
        onClick={onShotStart}
        disabled={disabled || dmLoading !== "idle" || startDone || confirming}
        className={`w-full py-3.5 rounded-2xl font-bold text-lg transition-colors
                    active:scale-95 disabled:cursor-not-allowed ${
          startDone
            ? "bg-green-50 text-gray-500 border-2 border-green-100"
            : "bg-green-500 hover:bg-green-600 text-white shadow-md border-2 border-green-600"
        }`}
      >
        {dmLoading === "start"
          ? "📡 GPS取得中..."
          : startDone
            ? guestMode ? "✅ 打点を記録済み" : resumed ? "✅ 計測中（前の計測の続き）" : "✅ 計測中"
            : guestMode
              ? "📍 打つ前に押してね"
              : `📍 第${shotCount + 1}打 打つ前に押してね`}
      </button>

      {/* 止まった場所: grey-disabled until 打つ前 done; vivid when active; pale-green ✅ after */}
      <button
        onClick={onShotEnd}
        disabled={disabled || dmLoading !== "idle" || !startDone || endDone || confirming}
        className={`w-full py-3.5 rounded-2xl font-bold text-lg transition-colors
                    active:scale-95 disabled:cursor-not-allowed ${
          endDone
            ? "bg-green-50 text-gray-500 border-2 border-green-100"
            : startDone
              ? "bg-green-500 hover:bg-green-600 text-white shadow-md border-2 border-green-600"
              : "bg-gray-100 text-gray-400 border-2 border-gray-200"
        }`}
      >
        {dmLoading === "end"
          ? "📡 GPS取得中..."
          : endDone
            ? "✅ 着地点を記録済み"
            : "📍 打った後（止まった場所）で押してね"}
      </button>

      {/* 押し忘れ対策：このボタンで完了することを事前に明示する。
          （距離が出た時点で作業完了と錯覚し、以前の「記録する」ボタンを
            押し忘れる事故が実機ラウンドで起きたため） */}
      {startDone && !endDone && dmLoading === "idle" && (
        <p className="text-center text-sm text-gray-500">
          {guestMode
            ? "押すと距離を大きく表示します（保存はしません）"
            : "押すとその場で記録まで完了します"}
        </p>
      )}

      {/* 距離メーター（飛距離表示）— 常時表示。
          dmStart 未設定 / 計測前: 「📍 0Y / 0m」を初期表示
          dmStart → dmEnd 中: pair-scoped watchPosition のライブ値で更新
          dmEnd 確定後: 最終直線距離を表示（confirm／cancel で 0/0 に戻る） */}
      <div className="text-center py-1">
        <span className="text-2xl font-bold text-green-900 tabular-nums">
          📍 {Math.round(dmDistance?.yards ?? 0)}Y
        </span>
        <span className="text-xl text-green-600 tabular-nums ml-2">
          / {Math.round(dmDistance?.meters ?? 0)}m
        </span>
      </div>


      {/* Cancel — always visible while recording; small, discreet blue underline.
          「このショットを記録する」ボタンは廃止（「打った後」で保存まで完了する）。 */}
      {!confirming && (
        <button
          onClick={onCancel}
          className="block mx-auto text-base text-blue-600 hover:text-blue-800 underline py-1"
        >
          {guestMode ? "同伴者の計測をやめる" : "キャンセル"}
        </button>
      )}
    </div>
  );
}

// ── CompactScoreEntry: tap value → numeric keypad modal ──────────────

// FW／左／右の3択。par4以上のホールでのみ表示（Par3には出さない）。
const FAIRWAY_ENTRY_OPTIONS: { value: FairwayResult; label: string }[] = [
  { value: "hit",   label: "FW ◯" },
  { value: "left",  label: "左" },
  { value: "right", label: "右" },
];

function CompactScoreEntry({
  par, score, putts, fairwayResult, onParChange, onScoreChange, onPuttsChange, onFairwayChange,
  autoOpenPutts, onPuttsKeypadClosed,
}: {
  par: number | null;
  score: number | null;
  putts: number | null;
  fairwayResult: FairwayResult | null;
  onParChange: (par: number) => void;
  onScoreChange: (score: number) => void;
  onPuttsChange: (putts: number) => void;
  onFairwayChange: (value: FairwayResult) => void;
  autoOpenPutts: boolean;
  onPuttsKeypadClosed: () => void;
}) {
  return (
    <div className="card !p-2 grid grid-cols-3 gap-2">
      <KeypadEntryRow label="パー"   value={par}   min={3} max={7}  onChange={onParChange} />
      <KeypadEntryRow label="打数"   value={score} min={1} max={99} onChange={onScoreChange} />
      <KeypadEntryRow
        label="パット" value={putts} min={0} max={99} onChange={onPuttsChange}
        forceOpen={autoOpenPutts} onClosed={onPuttsKeypadClosed}
      />
      {par != null && par >= 4 && (
        <div className="col-span-3 grid grid-cols-3 gap-2 pt-2 mt-1 border-t border-green-100">
          {FAIRWAY_ENTRY_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => onFairwayChange(opt.value)}
              className={`h-10 rounded-lg border-2 text-sm font-bold transition-colors active:scale-95 ${
                fairwayResult === opt.value
                  ? "bg-green-600 border-green-600 text-white"
                  : "bg-white border-green-200 text-green-600 hover:bg-green-50"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// One row: label + current-value chip. Tap the chip to open the keypad.
// forceOpen: 親からキーパッドを開かせる（打数確定後のパット自動入力）。
// onClosed: 確定・キャンセルどちらで閉じても呼ぶ（入力完了の合図）。
function KeypadEntryRow({
  label, value, min, max, onChange, forceOpen = false, onClosed,
}: {
  label: string;
  value: number | null;
  min: number;
  max: number;
  onChange: (n: number) => void;
  forceOpen?: boolean;
  onClosed?: () => void;
}) {
  const [manualOpen, setManualOpen] = useState(false);
  const open = manualOpen || forceOpen;
  function close() {
    setManualOpen(false);
    onClosed?.();
  }
  return (
    <>
      <div className="flex flex-col items-center gap-1">
        <span className="text-base font-semibold text-green-700">{label}</span>
        <button
          onClick={() => setManualOpen(true)}
          className="w-full h-12 rounded-xl border-2 border-green-300 bg-white hover:bg-green-50
                     active:bg-green-100 active:scale-[0.98] text-2xl font-bold text-green-700
                     tabular-nums transition-colors"
        >
          {value ?? "—"}
        </button>
      </div>
      {open && (
        <NumericKeypadModal
          label={label}
          initialValue={value}
          min={min}
          max={max}
          onConfirm={(n) => { onChange(n); close(); }}
          onClose={close}
        />
      )}
    </>
  );
}

// Phone-dial style keypad: 1-9 grid, ⌫ / 0 / 確定 on the bottom row.
// Large hit targets for glove + one-hand use on the course.
function NumericKeypadModal({
  label, initialValue, min, max, onConfirm, onClose,
}: {
  label: string;
  initialValue: number | null;
  min: number;
  max: number;
  onConfirm: (n: number) => void;
  onClose: () => void;
}) {
  const maxLen = String(max).length;
  const [input, setInput] = useState<string>(initialValue != null ? String(initialValue) : "");
  // Once the user starts typing, the first digit replaces the seeded value
  // rather than appending — matches phone-dial expectations when re-editing.
  const [touched, setTouched] = useState(false);

  function press(digit: string) {
    setInput((cur) => {
      const base = touched ? cur : "";
      const next = (base + digit).replace(/^0+(?=\d)/, "");
      if (next.length > maxLen) return cur;
      return next;
    });
    setTouched(true);
  }
  function backspace() {
    setInput((cur) => (touched ? cur : "").slice(0, -1));
    setTouched(true);
  }

  const parsed = input === "" ? null : parseInt(input, 10);
  const valid = parsed !== null && parsed >= min && parsed <= max;

  function handleConfirm() {
    if (!valid || parsed == null) return;
    onConfirm(parsed);
  }

  return (
    <div
      role="dialog"
      aria-label={`${label}を入力`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="w-full max-w-sm bg-white rounded-2xl shadow-xl p-4 space-y-3">
        <div className="flex items-baseline justify-between">
          <h3 className="text-lg font-bold text-green-800">{label}を入力</h3>
          <span className="text-xs text-gray-500">範囲: {min}〜{max}</span>
        </div>

        <div className="h-16 rounded-xl border-2 border-green-300 bg-green-50 flex items-center justify-center">
          <span className="text-4xl font-bold text-green-700 tabular-nums">
            {input === "" ? "—" : input}
          </span>
        </div>

        <p
          className={`text-sm text-center min-h-[1.25rem] ${
            input !== "" && !valid ? "text-red-600" : "text-transparent"
          }`}
        >
          {min}〜{max}の範囲で入力してください
        </p>

        <div className="grid grid-cols-3 gap-2">
          {["1","2","3","4","5","6","7","8","9"].map((k) => (
            <button
              key={k}
              onClick={() => press(k)}
              className="h-14 rounded-xl bg-gray-100 hover:bg-gray-200 active:bg-gray-300
                         active:scale-95 text-2xl font-bold text-gray-800 transition-colors"
            >
              {k}
            </button>
          ))}
          <button
            onClick={backspace}
            disabled={input === ""}
            className="h-14 rounded-xl bg-gray-200 hover:bg-gray-300 active:bg-gray-400
                       active:scale-95 text-xl font-bold text-gray-700 transition-colors
                       disabled:opacity-40 disabled:cursor-not-allowed"
            aria-label="1文字消す"
          >
            ⌫
          </button>
          <button
            onClick={() => press("0")}
            className="h-14 rounded-xl bg-gray-100 hover:bg-gray-200 active:bg-gray-300
                       active:scale-95 text-2xl font-bold text-gray-800 transition-colors"
          >
            0
          </button>
          <button
            onClick={handleConfirm}
            disabled={!valid}
            className="h-14 rounded-xl bg-green-600 hover:bg-green-700 active:bg-green-800
                       active:scale-95 text-base font-bold text-white shadow-sm transition-colors
                       disabled:opacity-40 disabled:cursor-not-allowed"
          >
            確定
          </button>
        </div>

        <button
          onClick={onClose}
          className="w-full h-10 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700
                     text-sm font-medium transition-colors"
        >
          キャンセル
        </button>
      </div>
    </div>
  );
}

