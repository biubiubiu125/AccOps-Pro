/** 系统设置 API */
import client, { API_PREFIX } from './client';

export interface Settings {
  debug_mode: boolean;
  headless_mode: boolean;
  default_sms_provider_id: string;
  age_verify_enabled: boolean;
  card_number: string;
  card_expiry: string;
  card_cvv: string;
  card_zip: string;
  cliproxy_base_url: string;
  cliproxy_api_key: string;
  proxy_type: string;
  proxy_host: string;
  proxy_port: string;
  proxy_username: string;
  proxy_password: string;
  yescaptcha_key: string;
  auto_rt_enabled: boolean;
  health_auto_enabled: boolean;
}

/** 获取系统设置 */
export const getSettings = () =>
  client.get<Settings>(`${API_PREFIX}/settings`);

/** 更新系统设置 */
export const updateSettings = (data: Partial<Settings>) =>
  client.put<Settings>(`${API_PREFIX}/settings`, data);

/** 测试全局代理出口 IP */
export const testProxy = () =>
  client.post<{ ok: boolean; exit_ip?: string; message?: string }>(`${API_PREFIX}/settings/proxy-test`);
