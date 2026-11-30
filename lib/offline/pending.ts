// 指定ラウンドの「端末に溜まったまま、まだDBへ送れていない記録」があるかを調べる。
// スコアフォト画面はDBから読み直して画像を作るため、未送信が残っている間は
// 画像に反映されない。結果画面の「スコアフォトを作る」ボタンの表示判定に使う。
//
// 対象：pending_holes / pending_shots / pending_score_updates / pending_round_updates
// のうち round_id が一致するもの、および pending_shot_updates のうち
// このラウンドのショット（shotIds）に対するもの。
// shot_distances（番手別スタッツ）はラウンドに紐づかず画像にも使わないため対象外。

import {
  getAllHoles,
  getAllShots,
  getAllScoreUpdates,
  getAllRoundUpdates,
  getAllShotUpdates,
} from "@/lib/offline/db";

export async function hasPendingForRound(roundId: string, shotIds: string[]): Promise<boolean> {
  const [holes, shots, scores, rounds, shotUpdates] = await Promise.all([
    getAllHoles(),
    getAllShots(),
    getAllScoreUpdates(),
    getAllRoundUpdates(),
    getAllShotUpdates(),
  ]);
  if (holes.some((h) => h.round_id === roundId)) return true;
  if (shots.some((s) => s.round_id === roundId)) return true;
  if (scores.some((s) => s.round_id === roundId)) return true;
  if (rounds.some((r) => r.round_id === roundId)) return true;
  const ids = new Set(shotIds);
  return shotUpdates.some((u) => ids.has(u.id));
}
