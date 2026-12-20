/**
 * KAI-1.0 Free Google Drive Auto-Archive Webhook (Google Apps Script)
 *
 * 1. https://script.google.com で新規プロジェクト作成
 * 2. このコードを貼り付け -> デプロイ -> 新しいデプロイ -> ウェブアプリ
 *    (実行するユーザー: 自分 / アクセスできるユーザー: 全員)
 * 3. 発行された URL を Cloudflare Workers のシークレットへ登録:
 *    npx wrangler secret put GOOGLE_DRIVE_WEBHOOK_URL
 *    (任意: 保存先フォルダIDを GOOGLE_DRIVE_FOLDER_ID に登録)
 */
function doPost(e) {
  try {
    var payload = JSON.parse(e.postData.contents);
    var filename = payload.filename || ('KAI-1.0_minutes_' + Date.now() + '.md');
    var content = payload.content || '';
    var folder = payload.folderId
      ? DriveApp.getFolderById(payload.folderId)
      : DriveApp.getRootFolder();

    var file = folder.createFile(filename, content, MimeType.PLAIN_TEXT);
    return ContentService.createTextOutput(
      JSON.stringify({
        ok: true,
        fileId: file.getId(),
        url: file.getUrl(),
      })
    ).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: String(err) })
    ).setMimeType(ContentService.MimeType.JSON);
  }
}
