import { PageLoader } from "@/components/PageLoader";
import { isAiApiEnabled } from "@/lib/aiApi";

// Claude API を使う機能の一時停止中は「AI」を外した表記にする（lib/aiApi.ts）
export default function Loading() {
  return <PageLoader message={isAiApiEnabled() ? "🤖 AIマネージャーを準備中…" : "🤖 ルール・コース情報を準備中…"} />;
}
