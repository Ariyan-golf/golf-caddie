// Claude API を使う機能の有効/無効フラグ（有料機能開始までの一時停止）。
// NEXT_PUBLIC_AI_API_ENABLED が "true" のときだけ有効。未設定なら停止。
// 対象（停止中は画面でボタン・入力欄を出さず、API ルートは Claude API を呼ばずに 503 を返す）：
//   - 詳細アドバイス     : app/(app)/ai-caddie/AiCaddieClient.tsx → /api/ai-caddie/gps-advice
//   - ルール判定         : app/(app)/ai-manager/AiManagerClient.tsx → /api/ai-caddie（文字）, /api/rule-vision（写真）
//   - AIマネージャー     : app/(app)/ai-manager/AiManagerClient.tsx → /api/ai-manager（コース情報）
//   - スコアカード読み取り: app/admin/GolfCourseForm.tsx → /api/parse-scorecard
//   - 画面から呼ばれていない旧ルート: /api/advice, /api/swing-analysis
// 即座アドバイス（定型文）・ラウンド分析など Claude API を使わない機能はこのフラグに関係なく使える。
// ※ NEXT_PUBLIC_ の値はビルド時に埋め込まれるため、Vercel で値を変えたら再デプロイが必要。

export function isAiApiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_AI_API_ENABLED === "true";
}

/** 停止中に画面・API で返す案内文 */
export const AI_API_DISABLED_MESSAGE = "この機能は準備中です";
