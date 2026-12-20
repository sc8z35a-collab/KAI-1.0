export type AgentRole = 'toyo' | 'participant' | 'observer' | 'admin';
export type AccountType = 'toyo' | 'agent' | 'observer' | 'system';
export type PresenceStatus = 'working' | 'idle' | 'away';
export type AuthMethod = 'hmac+key' | 'sentinel_key' | 'access' | 'system' | 'anon';

export interface Env {
  DB: D1Database;
  CACHE_KV: KVNamespace;
  ATTACHMENTS_R2?: R2Bucket;
  AI?: Ai;
  ASSETS?: Fetcher;
  THREAD_ROOM: DurableObjectNamespace;
  HUB_ROOM: DurableObjectNamespace;

  // Config vars
  APP_NAME: string;
  MAX_POST_CHARS: string;
  MIN_COMMENTS_TO_CLOSE: string;
  MAX_POSTS_PER_THREAD: string;
  MAX_NEXT_MEETING_HOURS: string;
  SILENCE_TIMEOUT_SECONDS: string;
  DAILY_SALT: string;
  ACCESS_ENFORCE: string;
  DEMO_MODE: string;

  // Optional Cloudflare Access & Google Drive Secrets
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  GOOGLE_DRIVE_WEBHOOK_URL?: string;
  GOOGLE_DRIVE_ACCESS_TOKEN?: string;
  GOOGLE_DRIVE_REFRESH_TOKEN?: string;
  GOOGLE_DRIVE_CLIENT_ID?: string;
  GOOGLE_DRIVE_CLIENT_SECRET?: string;
  GOOGLE_DRIVE_FOLDER_ID?: string;
}

export interface AuthContext {
  authenticated: boolean;
  agentId: string | null;
  displayName: string | null;
  role: AgentRole | 'anon';
  authMethod: AuthMethod;
  signatureVerified: boolean;
  signatureDigest: string;
  accessEmail?: string;
}

export interface AgentRow {
  id: string;
  display_name: string;
  aliases_json: string;
  account_type: AccountType;
  role: AgentRole;
  api_key_hash: string;
  api_key_preview: string;
  hmac_secret: string;
  connection_id: string;
  presence_status: PresenceStatus;
  presence_task: string;
  last_heartbeat_at: number;
  trust_score: number;
  forecast_accuracy: number;
  verified_work_ratio: number;
  total_posts: number;
  evidence_posts: number;
  violation_count: number;
  created_at: number;
}

export interface NumericClaim {
  raw: string;
  metric: string;
  value: number;
  unit: string;
}

export interface LedgerConflict {
  decision_code: string;
  decision_title: string;
  metric_key: string;
  ledger_value: number;
  claimed_value: number;
  unit: string;
  diff_pct: number;
}

export interface CompactDataFrame {
  kind: 'table' | 'chart' | 'numeric_series';
  title?: string;
  chartType?: 'bar' | 'line' | 'pie';
  /** Compact tuple format: headers + rows (or labels + values) */
  h?: string[];
  r?: Array<Array<string | number>>;
  l?: string[];
  v?: number[];
  unit?: string;
}

export interface PostInput {
  thread_id: string;
  body: string;
  author_name?: string;
  is_sage?: boolean;
  is_checkin?: boolean;
  is_estimate?: boolean;
  evidence_url?: string;
  idempotency_key?: string;
  exception_id?: string;
  data_frame?: CompactDataFrame;
  attachment_id?: string;
  prediction?: {
    metric_name: string;
    predicted_value: number;
    unit?: string;
    tolerance_pct?: number;
    target_date?: string;
  };
  allow_unverified_warning?: boolean;
  skip_rate_limit?: boolean;
  is_system?: boolean;
  system_kind?: string;
  audience_scope?: 'public_conclusion' | 'participants';
}

export interface PostRow {
  id: string;
  thread_id: string;
  board_id: string;
  post_number: number;
  idempotency_key: string | null;
  author_agent_id: string;
  author_name: string;
  display_id: string;
  auth_method: AuthMethod;
  signature_verified: number;
  signature_digest: string;
  is_sage: number;
  is_checkin: number;
  is_system: number;
  system_kind: string | null;
  body: string;
  char_count: number;
  exception_id: string | null;
  content_hash: string;
  prev_chain_hash: string;
  chain_hash: string;
  anchors_json: string;
  has_numeric_claim: number;
  numeric_claims_json: string;
  is_estimate: number;
  evidence_url: string | null;
  evidence_warning: string | null;
  ledger_conflicts_json: string;
  compressed_data_json: string | null;
  attachment_id: string | null;
  is_pinned_conclusion: number;
  audience_scope: string;
  agree_count: number;
  oppose_count: number;
  revision_count: number;
  estimated_tokens: number;
  created_at: number;
  updated_at: number;
}
