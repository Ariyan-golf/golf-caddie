// ラウンド分析（結果カードの「📊 ラウンド分析」欄）。
// 外部APIは使わず、そのラウンドの FWキープ率・パーオン率・3パット数から
// 問題点を1つ選び、定型のアドバイス文を返す。
//
// 判定の考え方（優先順位の高い順に、しきい値を超えた最初の1つを問題点とする）:
//   1. 3パット : パット入力ホールの 6分の1 以上（18ホールなら3回以上）
//   2. FWキープ: 40% 未満
//   3. パーオン: 20% 未満
// どれにも当てはまらなければ「安定していた」旨の文を返す。
// 各項目は入力ホール数が最低数に満たなければ判定に使わない。
// 3項目とも使えないときは null（欄を表示しない）。

export interface AnalysisHole {
  par: number | null;
  score: number | null;
  putts: number | null;
  fairway_result: "hit" | "left" | "right" | null;
}

export type AnalysisKind = "three_putt" | "fairway" | "gir" | "good";

export interface RoundAnalysis {
  kind: AnalysisKind;
  /** 判定の根拠（例: "3パット 4回（パット入力18ホール中）"） */
  basis: string | null;
  advice: string;
}

// 判定に使う最低ホール数
const MIN_FAIRWAY_HOLES = 5; // par4以上・FW入力済み
const MIN_GIR_HOLES = 9;     // par・打数・パット入力済み
const MIN_PUTT_HOLES = 9;    // パット入力済み

// しきい値
const THREE_PUTT_RATIO = 1 / 6; // 3パット数 ÷ パット入力ホール数 がこれ以上で問題
const FAIRWAY_RATE_LIMIT = 40;  // FWキープ率(%) がこれ未満で問題
const GIR_RATE_LIMIT = 20;      // パーオン率(%) がこれ未満で問題

export function analyzeRound(holes: AnalysisHole[]): RoundAnalysis | null {
  // 3パット：パット未入力のホールは除外。パット3以上を3パットとして数える。
  const puttHoles = holes.filter((h) => h.putts != null);
  const threePutts = puttHoles.filter((h) => (h.putts as number) >= 3).length;
  const puttUsable = puttHoles.length >= MIN_PUTT_HOLES;

  // FWキープ：par4以上・fairway_result 入力済み（結果カードの表示と同じ条件）。
  const fwHoles = holes.filter((h) => h.par != null && h.par >= 4 && h.fairway_result != null);
  const fwKept = fwHoles.filter((h) => h.fairway_result === "hit").length;
  const fwLeft = fwHoles.filter((h) => h.fairway_result === "left").length;
  const fwRight = fwHoles.filter((h) => h.fairway_result === "right").length;
  const fwUsable = fwHoles.length >= MIN_FAIRWAY_HOLES;
  const fwRate = fwHoles.length > 0 ? Math.round((fwKept / fwHoles.length) * 100) : 0;

  // パーオン：打数 − パット ≦ パー − 2（結果カードの表示と同じ条件）。
  const girHoles = holes.filter((h) => h.par != null && h.score != null && h.putts != null);
  const girHit = girHoles.filter(
    (h) => (h.score as number) - (h.putts as number) <= (h.par as number) - 2,
  ).length;
  const girUsable = girHoles.length >= MIN_GIR_HOLES;
  const girRate = girHoles.length > 0 ? Math.round((girHit / girHoles.length) * 100) : 0;

  if (!puttUsable && !fwUsable && !girUsable) return null;

  if (puttUsable && threePutts / puttHoles.length >= THREE_PUTT_RATIO) {
    return {
      kind: "three_putt",
      basis: `3パット ${threePutts}回（パット入力${puttHoles.length}ホール中）`,
      advice: ADVICE.three_putt,
    };
  }
  if (fwUsable && fwRate < FAIRWAY_RATE_LIMIT) {
    return {
      kind: "fairway",
      basis: `FWキープ ${fwKept}/${fwHoles.length}（${fwRate}%）左${fwLeft}・右${fwRight}`,
      // 外れた方向（左右の多い方）で文を切り替える。同数なら方向を問わない文。
      advice:
        fwLeft > fwRight ? ADVICE.fairway_left
        : fwRight > fwLeft ? ADVICE.fairway_right
        : ADVICE.fairway_even,
    };
  }
  if (girUsable && girRate < GIR_RATE_LIMIT) {
    return {
      kind: "gir",
      basis: `パーオン ${girHit}/${girHoles.length}（${girRate}%）`,
      advice: ADVICE.gir,
    };
  }
  return { kind: "good", basis: null, advice: ADVICE.good };
}

// アドバイス文（キャディが話しかける丁寧語・1〜2文）
export const ADVICE = {
  three_putt:
    "今日は3パットが少し多めでした。次のラウンドでは、長い距離のファーストパットをカップの周り1メートル以内に寄せることを意識してみましょう。",
  fairway_left:
    "今日はティーショットが左に外れることが多かったですね。ティーグラウンドの左側にティーアップして、フェアウェイの右半分を狙うと、ミスしてもフェアウェイに残りやすくなります。",
  fairway_right:
    "今日はティーショットが右に外れることが多かったですね。ティーグラウンドの右側にティーアップして、フェアウェイの左半分を狙うと、ミスしてもフェアウェイに残りやすくなります。",
  fairway_even:
    "今日はティーショットがフェアウェイを外れることが多かったですね。フェアウェイの広い側を狙って、ミスしても次が打ちやすい場所に置くことを意識してみてください。",
  gir:
    "今日はグリーンに乗せるまでに苦労されましたね。グリーンを狙うショットは、ピンではなくグリーンの真ん中を狙い、迷ったら番手を1つ大きくしてみてください。",
  good:
    "今日は大きな崩れのない、安定したラウンドでした。この調子で次のラウンドも楽しんでいきましょう。",
};
