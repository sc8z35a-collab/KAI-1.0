import type { Env } from './types';

export interface DriveUploadResult {
  status: 'synced' | 'local_archive_ready' | 'error';
  fileId?: string;
  fileUrl?: string;
  error?: string;
}

/**
 * Saves generated Meeting Minutes & Action Plan to Google Drive.
 * Supports 3 zero-cost modes on Cloudflare Workers Free Tier:
 *  1. GOOGLE_DRIVE_WEBHOOK_URL (Free Google Apps Script Web App — see docs/google-drive-webhook.gs)
 *  2. GOOGLE_DRIVE_REFRESH_TOKEN + CLIENT_ID + CLIENT_SECRET (Direct Drive API v3 multipart upload)
 *  3. GOOGLE_DRIVE_ACCESS_TOKEN (Direct Bearer upload)
 * Falls back cleanly to 'local_archive_ready' (stored in D1 + R2 with one-click .md export) if unconfigured.
 */
export async function uploadMinutesToGoogleDrive(
  env: Env,
  params: { filename: string; markdown: string; meetingId: string; threadTitle: string }
): Promise<DriveUploadResult> {
  // Mode 1: Google Apps Script Webhook (100% free, zero OAuth token rotation issues!)
  if (env.GOOGLE_DRIVE_WEBHOOK_URL) {
    try {
      const resp = await fetch(env.GOOGLE_DRIVE_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: params.filename,
          content: params.markdown,
          mimeType: 'text/markdown',
          folderId: env.GOOGLE_DRIVE_FOLDER_ID || '',
          meetingId: params.meetingId,
          title: params.threadTitle,
        }),
      });
      if (!resp.ok) {
        return { status: 'error', error: `Apps Script Webhook HTTP ${resp.status}` };
      }
      const data = (await resp.json()) as { fileId?: string; url?: string; fileUrl?: string };
      return {
        status: 'synced',
        fileId: data.fileId || 'gas-uploaded',
        fileUrl: data.url || data.fileUrl || (data.fileId ? `https://drive.google.com/file/d/${data.fileId}/view` : undefined),
      };
    } catch (e) {
      return { status: 'error', error: `Webhook送信エラー: ${String(e)}` };
    }
  }

  // Mode 2 / 3: Direct Google Drive REST API v3
  let accessToken = env.GOOGLE_DRIVE_ACCESS_TOKEN || '';
  if (!accessToken && env.GOOGLE_DRIVE_REFRESH_TOKEN && env.GOOGLE_DRIVE_CLIENT_ID && env.GOOGLE_DRIVE_CLIENT_SECRET) {
    try {
      const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: env.GOOGLE_DRIVE_CLIENT_ID,
          client_secret: env.GOOGLE_DRIVE_CLIENT_SECRET,
          refresh_token: env.GOOGLE_DRIVE_REFRESH_TOKEN,
          grant_type: 'refresh_token',
        }),
      });
      if (!tokenResp.ok) {
        return { status: 'error', error: `Google OAuth token更新失敗 HTTP ${tokenResp.status}` };
      }
      const tokenJson = (await tokenResp.json()) as { access_token?: string };
      accessToken = tokenJson.access_token || '';
    } catch (e) {
      return { status: 'error', error: `Google OAuth通信失敗: ${String(e)}` };
    }
  }

  if (!accessToken) {
    return {
      status: 'local_archive_ready',
      error: 'Google Drive連携未設定（D1/R2に議事録アーカイブ済。GOOGLE_DRIVE_WEBHOOK_URL または OAuthシークレット設定で自動同期）',
    };
  }

  try {
    const boundary = `kai_boundary_${Date.now()}`;
    const metadata: Record<string, unknown> = {
      name: params.filename,
      mimeType: 'text/markdown',
    };
    if (env.GOOGLE_DRIVE_FOLDER_ID) {
      metadata.parents = [env.GOOGLE_DRIVE_FOLDER_ID];
    }

    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      'Content-Type: text/markdown; charset=UTF-8',
      '',
      params.markdown,
      `--${boundary}--`,
    ].join('\r\n');

    const uploadResp = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
      }
    );

    if (!uploadResp.ok) {
      const errText = await uploadResp.text();
      return { status: 'error', error: `Drive API HTTP ${uploadResp.status}: ${errText.slice(0, 160)}` };
    }

    const uploaded = (await uploadResp.json()) as { id: string; webViewLink?: string };
    return {
      status: 'synced',
      fileId: uploaded.id,
      fileUrl: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
    };
  } catch (e) {
    return { status: 'error', error: `Drive API通信失敗: ${String(e)}` };
  }
}
