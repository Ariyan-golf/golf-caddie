"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import LineLoginButton from "@/components/LineLoginButton";
import { isAiApiEnabled } from "@/lib/aiApi";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setLoading(true);

    const supabase = createClient();
    const { error } = await supabase.auth.signInWithPassword({ email, password });

    if (error) {
      setError("メールアドレスまたはパスワードが正しくありません");
      setLoading(false);
      return;
    }

    router.push("/");
    router.refresh();
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="w-full max-w-sm">
        {/* Logo */}
        <div className="text-center mb-8">
          <div className="w-16 h-16 bg-green-600 rounded-2xl flex items-center justify-center mx-auto mb-4">
            <span className="text-3xl">⛳</span>
          </div>
          <h1 className="text-2xl font-bold text-green-800">Golf Caddie AI</h1>
          <p className="text-green-600 text-sm mt-1">
            {/* Claude API を使う機能の一時停止中は「AI」を外した表記にする（lib/aiApi.ts） */}
            {isAiApiEnabled() ? "AIがあなたのスコアを改善します" : "あなたのデータで、スコアアップを応援します"}
          </p>
        </div>

        <div className="card">
          <h2 className="text-lg font-semibold text-green-800 mb-4">ログイン</h2>

          {error && (
            <div className="bg-red-50 border border-red-200 text-red-600 rounded-xl p-3 mb-4 text-sm">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="label">メールアドレス</label>
              <input
                type="email"
                className="input"
                placeholder="golf@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoComplete="email"
              />
            </div>
            <div>
              <label className="label">パスワード</label>
              <input
                type="password"
                className="input"
                placeholder="••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="current-password"
              />
            </div>
            <button type="submit" className="btn-primary" disabled={loading}>
              {loading ? "ログイン中..." : "ログイン"}
            </button>
          </form>
        </div>

        <div className="mt-4">
          <div className="flex items-center gap-3 my-4">
            <hr className="flex-1 border-green-200" />
            <span className="text-xs text-green-500">または</span>
            <hr className="flex-1 border-green-200" />
          </div>
          <LineLoginButton />
        </div>

        <p className="text-center text-sm text-green-600 mt-4">
          アカウントをお持ちでない方は{" "}
          <Link href="/register" className="font-semibold text-green-700 underline">
            新規登録
          </Link>
        </p>

        <p className="text-center text-xs text-green-400 mt-4">
          <Link href="/terms" className="underline hover:text-green-600">利用規約</Link>
          <span className="mx-2">·</span>
          <Link href="/privacy" className="underline hover:text-green-600">プライバシーポリシー</Link>
        </p>
      </div>
    </div>
  );
}
