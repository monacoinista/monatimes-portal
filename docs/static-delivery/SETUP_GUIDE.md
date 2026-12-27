# モナタイムズ Phase 1：静的 JSON 配信（GitHub Actions + Pages）セットアップガイド

公開紙面データ（`feed` / `onchain` / `monadom` / `monacard`）を GitHub Actions で定期同期して静的 JSON 配信することで、**GAS コールドスタート待ちをなくし表示を高速化**する構成です。

追加コストは **0 円**（公開リポジトリのため GitHub Actions 無料枠無制限）。既存の GAS / スプレッドシート / 動的エンドポイント（`wallet_tx` / `reader_checkin` / `backnumbers` / `monameshi_story`）はそのまま維持します。

## 全体の仕組み

```text
[GAS Web App（既存スナップショット）]
        │  （GitHub Actions: 毎時17分・47分に差分同期）
        ▼
[data ブランチ: feed.json / onchain.json / monadom.json / monacard.json / meta.json]
        │  （assemble_pages.mjs でフロント資産と統合）
        ▼
[GitHub Pages: https://portal.n-ista.org/data/*.json]
```

### フロントエンド（`index.html`）の 3 段フォールバック

1. **同一オリジン静的配信**: `./data/{name}.json`（5 秒タイムアウト・爆速）
2. **GitHub Raw フォールバック**: `raw.githubusercontent.com/monacoinista/monatimes-portal/data/{name}.json`（6 秒タイムアウト）
3. **GAS 直接フォールバック**: `GAS_API_URL`（15 秒タイムアウト。静的データが 12 時間以上古い場合や障害時）

そのため、GitHub Pages の配信設定を切り替える途中でもダウンタイムは発生しません。

---

## 本番反映手順（初回 1 回だけ）

### Step 1: ブランチを `main` に反映
`feat/static-json-delivery` ブランチを GitHub に push し、内容確認のうえ `main` へマージします。

### Step 2: GitHub Pages のソースを「GitHub Actions」に切替（重要）
リポジトリの **Settings → Pages → Build and deployment → Source** を以下に変更します：

- `Deploy from a branch` → **`GitHub Actions`**

> ⚠️ これに切り替える前は `sync-static-feeds.yml` / `deploy-pages.yml` の `configure-pages` ステップがエラーになります。`index.html` 自体は 2 段目の `raw.githubusercontent.com` / 3 段目の `GAS_API_URL` で動き続けます。

### Step 3: Workflow permissions を確認
**Settings → Actions → General → Workflow permissions** が **`Read and write permissions`** になっていることを確認します（`data` ブランチ作成・push に必要）。

> 任意：GAS の URL を将来変更したい場合は **Settings → Secrets and variables → Actions → Variables** に `GAS_API_URL` を登録すればコード変更なしで差し替えられます。

### Step 4: 初回手動実行で動作確認
1. **Actions → Sync Static Feeds → Run workflow** を実行（初回は `force_deploy: true` 推奨）。
2. `data` ブランチが自動作成され、`feed.json` / `onchain.json` / `monadom.json` / `monacard.json` / `meta.json` が生成されたことを確認。
3. ブラウザで `https://portal.n-ista.org/data/meta.json` が表示されることを確認。
4. ブラウザの DevTools → Network タブで `feed.json` が高速に読み込まれていることを確認。

---

## 安全設計・注意点

- **差分がない時はコミットしない**: `feed` / `onchain` / `monadom` / `monacard` に変化がない回は `meta.json` も更新せず、`data` ブランチに空コミットを増やしません。
- **メンテナンスモード対応**: `feed` が `maintenance: true` を返したときは `feed.json` にメンテ状態を保存しつつ、他の 3 JSON は上書きせず保護します。
- **部分障害耐性**: 補助エンドポイント（`onchain` / `monadom` / `monacard`）が一時 500 等で落ちても、既存の正常 JSON があれば保持して警告だけ出します。
- **バックエンド非公開化**: `assemble_pages.mjs` が `index.html`, `about.html`, `favicon.svg`, `CNAME`, `assets/`, `data/*.json`, `.nojekyll` のみを `_site/` へコピーするため、`コード.js` や `monachaya.js` 等は Pages 配信物に含まれません。
- **ローカル WIP**: `clasp` 運用には影響しません（`.claspignore` に `_site/**`, `data/**` を追加済み）。

---

## Phase 2（今後の拡張候補）

1. 巡回クローラー（RSS / API 取得）と Gemini 要約・日替わり朝刊の生成を Node.js（GitHub Actions）へ段階移植する。
2. 動的機能（`wallet_tx` / `reader_checkin` / `backnumbers` / `monameshi_story`）のみ薄い GAS（または Workers）に残す。
