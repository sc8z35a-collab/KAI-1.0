# KAI-1.0 Project Rules

- 修正・追加作業が完了しローカル検証（`npm run typecheck`・`node --check public/app.js`・ローカルD1マイグレーション・`npm run test:e2e`）を通過したら、確認待ちせず自動で `main` へコミット・プッシュ（別ブランチ作業時はマージしてプッシュ）し、続けて本番反映（`npm run db:migrate:remote` → `npx wrangler deploy`）まで実行する。
- テスト失敗時やシークレット混入の恐れがある場合はコミット・デプロイを停止し報告する。
- Cloudflare認証が未設定（`CLOUDFLARE_API_TOKEN` 未設定など）の場合はプッシュまで完了させ、認証不足で停止した本番反映コマンドを簡潔に報告する。
- 応答は無駄な文章を省き、必要最低限のみ記載する。
