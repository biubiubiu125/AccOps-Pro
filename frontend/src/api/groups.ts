/** 分组相关 API */
import client, { API_PREFIX } from './client';
import type { Group } from '@/types';

export const getGroupList = (search?: string) => {
  const params = new URLSearchParams();
  if (search) params.append('search', search);
  const qs = params.toString();
  return client.get<{ groups: Group[] }>(`${API_PREFIX}/groups${qs ? `?${qs}` : ''}`);
};

export const getGroup = (id: number) =>
  client.get<Group>(`${API_PREFIX}/groups/${id}`);

export const createGroup = (data: { name: string; notes?: string }) =>
  client.post<{ id: number; message: string }>(`${API_PREFIX}/groups`, data);

export const updateGroup = (id: number, data: { name: string; main_account_id?: number; notes?: string }) =>
  client.put<{ message: string }>(`${API_PREFIX}/groups/${id}`, data);

export const deleteGroup = (id: number) =>
  client.delete<{ message: string }>(`${API_PREFIX}/groups/${id}`);

export const addAccountToGroup = (groupId: number, accountId: number) =>
  client.post<{ message: string }>(`${API_PREFIX}/groups/${groupId}/accounts/${accountId}`);

export const removeAccountFromGroup = (accountId: number) =>
  client.delete<{ message: string }>(`${API_PREFIX}/groups/accounts/${accountId}`);

export const setMainAccount = (groupId: number, accountId: number) =>
  client.put<{ message: string }>(`${API_PREFIX}/groups/${groupId}/main-account/${accountId}`);

export interface GroupSummary {
  group_count: number; mother_count: number; member_count: number;
  free_seats: number; white_count: number; white_logged_in: number;
}

export const getGroupSummary = () =>
  client.get<GroupSummary>(`${API_PREFIX}/groups/summary`);

export interface PullResult {
  group_id: number; remaining_before: number;
  blocked: { id: number; email: string; reason: string }[];
  results: { id: number; email: string; success: boolean; stage: string; error: string }[];
  rt_results: { id: number; email?: string; success: boolean; error: string }[];
  success_count: number; fail_count: number;
}

export const pullToGroup = (groupId: number, accountIds: number[], autoRt?: boolean) =>
  client.post<PullResult>(`${API_PREFIX}/groups/${groupId}/pull`, {
    account_ids: accountIds, auto_rt: autoRt ?? null,
  });

export const replaceGroupMember = (groupId: number, oldAccountId: number, newAccountId: number) =>
  client.post<PullResult>(`${API_PREFIX}/groups/${groupId}/replace-member`, {
    old_account_id: oldAccountId, new_account_id: newAccountId, auto_rt: null,
  });

export const migrateGroupMembers = (groupId: number, targetGroupId: number, accountIds?: number[]) =>
  client.post<PullResult>(`${API_PREFIX}/groups/${groupId}/migrate-members`, {
    target_group_id: targetGroupId, account_ids: accountIds ?? null, auto_rt: null,
  });

export const getGroupOperationLogs = (groupId: number) =>
  client.get<{ logs: import('@/types').OperationLog[] }>(`${API_PREFIX}/groups/${groupId}/operation-logs`);
