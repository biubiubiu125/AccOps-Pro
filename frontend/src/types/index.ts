/** 数据类型定义 */

import type { AccountStatus } from '@/constants/accountStatus'

export interface Tag {
  id: number;
  name: string;
  sort_order?: number;
  accounts_count?: number;
  created_at?: string;
  updated_at?: string;
}

export interface Account {
  id: number;
  email: string;
  password: string;
  recovery_email?: string;
  totp_secret?: string;
  family_group_id?: number;
  is_family_owner?: boolean;
  is_family_pending?: boolean;
  family_member_count?: number;
  subscription_status?: string;
  subscription_expiry?: string;
  role?: string; // mother / white / member / ''
  role_manual?: boolean;
  subscription_tier?: string; // free / pro / ultra_5x / ultra_20x
  subscription_source?: string; // own / shared / ''
  health_status?: string;
  ag_status?: string; // ok/quota_full/need_validation/banned/rt_invalid/error
  ag_tier?: string;
  ag_quota_min?: number | null;
  ag_detail?: string;
  ag_validation_url?: string;
  ag_checked_at?: string;
  ag_error?: string;
  health_checked_at?: string;
  health_error?: string;
  rt_status?: string;
  rt_error?: string;
  has_oauth_credential?: boolean;
  validation_url?: string;
  notes?: string;
  retired_at?: string;
  status?: AccountStatus;
  login_status?: string;
  last_login_at?: string;
  login_error?: string;
  tags?: Tag[];
  created_at?: string;
  updated_at?: string;
}

/** 账号创建/更新请求体 (与响应 Account 区分开) */
export interface AccountInput {
  email: string;
  password?: string;
  recovery_email?: string;
  totp_secret?: string;
  group_id?: number | null;
  notes?: string;
  tag_ids?: number[];
  role?: string;
}

export interface Group {
  id: number;
  name: string;
  main_account_id?: number;
  main_account_email?: string;
  member_count?: number;
  notes?: string;
  accounts?: Account[];
  created_at?: string;
  updated_at?: string;
}

export interface TOTPResponse {
  code: string;
  remaining: number;
  formatted: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
}

export interface OperationLog {
  id: number;
  action: string;
  account_id?: number;
  account_email?: string;
  group_id?: number;
  success: boolean;
  message?: string;
  created_at?: string;
}
