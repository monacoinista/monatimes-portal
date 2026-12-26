# もなめし年代記「Gemini AI Pro 壁打ち → GitHub 自動PR」セットアップガイド

API の従量課金ゼロ・Antigravity 枠の消費ゼロ・**Google AI Pro 定額内だけ**で、スマホからいつでも `LORE_MONAMESHI.md` を壁打ち＆PR更新できるようにする手順です。

## 全体の流れ

```text
[GitHub: main の LORE_MONAMESHI.md]
        │  （GAS 定期トリガー：15分おき自動同期）
        ▼
[Google ドキュメント]
        │  （Gem の「知識」にドライブから紐づけ）
        ▼
[Gemini アプリ（PC / スマホ）] ── 壁打ち → 変更パッチ JSON を出力・コピー
        │
        ▼
[GitHub Issue 専用フォーム（スマホ可）] ── 貼り付けて送信
        │
        ▼
[GitHub Actions] ── オーナー本人確認 → パッチ検証・適用 → Pull Request 自動作成
        │
        ▼
[GitHub で Diff 確認 → Merge] ── Issue 自動クローズ＆次回同期で Google ドキュメントへ反映
```

---

## 初回セットアップ（PC で 1 回だけ実施・約 10 分）

### Step 1: 変更を `main` に反映し、GitHub Actions の PR 作成を許可する
1. このブランチ（`feat/lore-patch-automation`）を `monacoinista/monatimes-portal` の `main` に反映（push → PR マージ）します。
2. GitHub のリポジトリ設定を開きます：
   `Settings` → `Actions` → `General` → **`Workflow permissions`**
3. 以下を設定して **Save**：
   - **Read and write permissions** を選択
   - **Allow GitHub Actions to create and approve pull requests** にチェックを入れる

> ⚠️ このチェックが入っていないと、GitHub Actions が PR を自動作成できずにエラーになります。

### Step 2: Google ドキュメント自動同期 GAS を設定する
1. [Google Apps Script](https://script.google.com/) で「新しいプロジェクト」を作成（例：`monameshi-lore-sync`）。
2. [`sync_lore_to_gdoc.gs`](./sync_lore_to_gdoc.gs) の中身をすべて貼り付けて保存。
3. エディタ上部の実行関数で **`setupLoreSyncDoc`** を選び、「実行」をクリック。
   - 初回のみ権限承認画面が出るので許可します（自分のドライブのドキュメント作成と外部 URL 取得）。
   - 実行ログに作成された Google ドキュメントの **URL** が表示されるので控えます。
4. 続けて **`install15MinTrigger`**（または `installHourlyTrigger`）を 1 回だけ実行します。
   - これで `LORE_MONAMESHI.md` に変更があったときだけ自動で Google ドキュメントが最新化されます。

### Step 3: PC ブラウザで Gemini の「Gem」を作成する
1. PC ブラウザで [gemini.google.com](https://gemini.google.com/) を開き、左メニューの **Gem** → **新しい Gem** をクリック。
2. 名前：例 **`もなめし年代記 正史編集官`**
3. 指示（Instructions）：[`GEM_INSTRUCTIONS.md`](./GEM_INSTRUCTIONS.md) のコードブロック内をそのまま貼り付け。
4. 知識（Knowledge）：**ファイルを追加** → **Google ドライブから追加** を選び、Step 2 で作成された **`もなめし年代記 正史バイブル（GitHub自動同期）`** を選択。
5. 保存します。

> **重要**：ローカルから `.md` を直接アップロードせず、必ず **Google ドライブの Google ドキュメント形式** で紐づけてください。そうすることで、自動同期された最新内容が新しいチャットを開くたびに読み込まれます。

### Step 4: スマホ用ショートカットを登録する
スマホのブラウザのホーム画面／ブックマークに、以下の専用 Issue 作成 URL を登録しておくと 1 タップで更新フォームが開けます：

```text
https://github.com/monacoinista/monatimes-portal/issues/new?template=lore-update.yml
```

---

## 日常の運用フロー（スマホだけで完結）

1. **壁打ち**：スマホの Gemini アプリで「もなめし年代記 正史編集官」Gem の **新しいチャット** を開き、設定を相談する（※前回の更新後に古いチャットを続けると古い内容を参照することがあるため、更新を挟んだら新チャット推奨）。
2. **パッチ出力**：まとまったら **「変更パッチを出力して」** と送信 → 出てきた JSON コードブロックの「コピー」をタップ。
3. **送信**：ブックマークの Issue 作成 URL を開き、貼り付けて **Submit new issue** をタップ。
4. **差分確認＆マージ**：10〜20 秒後に Issue に PR のリンクと **差分確認（Files changed）** リンクが自動コメントされます。内容を確認して **Merge** を押せば完了です。

---

## トラブルシュート

### パッチ検証エラーのコメントが返ってきた場合
- Issue に自動返信される **「そのまま Gemini に貼って修正させる用プロンプト」** をコピーして Gemini に貼り付けます。
- 修正された JSON が出力されたら、**その Issue を編集（Edit）** して貼り直し、保存すれば自動で再実行されます（新しい Issue を立て直す必要はありません）。

### 同じ Issue を何回も編集して微調整したい場合
- 何度編集しても、同じ PR ブランチ（`lore/issue-<番号>`）を強制更新し、既存 PR の内容を最新化します。

### すぐに Google ドキュメントへ最新設定を反映したい場合
- 15 分待たずにすぐ壁打ちしたいときは、GAS 側で `forceSyncLoreToGoogleDoc` を手動実行するか、そのまま少し待ってから Gem で新しいチャットを開いてください。

### セキュリティについて
- 公開リポジトリのため、ワークフローは **`github.actor == monacoinista` かつ `issue.user.login == monacoinista`** の場合のみ実行されます。第三者が同じラベルやタイトルで Issue を作っても一切実行されません。
- Issue 本文をシェルコマンドへ直接埋め込まず、GitHub API 経由で一時ファイルに保存してから Node スクリプトで検証・適用する安全な構成になっています。
- `.claspignore` に `.github/**` と `docs/**` を追加済みのため、既存の `clasp push` 運用には影響しません。
