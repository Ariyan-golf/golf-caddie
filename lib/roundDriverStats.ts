// 1ラウンド分のドライバー(1W)飛距離サマリ（最長・最長が出たホール・平均）。
// ラウンド詳細（/round/[id]）とスコアフォト画面（/round/[id]/share）の両方で使う。
// 既取得の holes→shots から算出し、追加クエリは行わない。記録が無ければ null。
// 条件は club='1w'・distance_yards 非null・deleted_at IS NULL（論理削除済みは除外）。

interface DriverStatsShot {
  club?: string | null;
  distance_yards?: number | null;
  deleted_at?: string | null;
}

interface DriverStatsHole {
  hole_number?: number | null;
  shots?: DriverStatsShot[] | null;
}

export interface RoundDriverStats {
  maxDriverYards: number | null;
  maxDriverHole: number | null;
  avgDriverYards: number | null;
}

export function computeRoundDriverStats(holes: DriverStatsHole[]): RoundDriverStats {
  let maxDriverYards: number | null = null;
  let maxDriverHole: number | null = null;
  let driverSumYards = 0;
  let driverCount = 0;
  for (const h of holes) {
    const holeNumber = h.hole_number ?? null;
    for (const s of h.shots ?? []) {
      if (s.club === "1w" && s.distance_yards != null && s.deleted_at == null) {
        if (maxDriverYards == null || s.distance_yards > maxDriverYards) {
          maxDriverYards = s.distance_yards;
          maxDriverHole = holeNumber;
        }
        driverSumYards += s.distance_yards;
        driverCount += 1;
      }
    }
  }
  const avgDriverYards = driverCount > 0 ? Math.round(driverSumYards / driverCount) : null;
  return { maxDriverYards, maxDriverHole, avgDriverYards };
}
