import { PageLoader } from "@/components/PageLoader";
import { isAiApiEnabled } from "@/lib/aiApi";

// Claude API を使う機能の一時停止中は「AI」を外した表記にする（lib/aiApi.ts）
export default function Loading() {
  return <PageLoader message={isAiApiEnabled() ? "🏌️ AIキャディを呼んでいます…" : "🏌️ キャディを呼んでいます…"} subMessage="キャラクターを準備中" />;
}
