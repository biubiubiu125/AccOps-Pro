import React, { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import {
  Button,
  Input,
  Select,
  Modal,
  Table,
  Pagination,
  Tooltip,
  Flex,
  App,
  Typography,
  Radio,
} from 'antd';
import type { TablePaginationConfig } from 'antd';
import type { FilterValue, SorterResult } from 'antd/es/table/interface';
import type { ResizeCallbackData } from 'react-resizable';
import {
  PlusOutlined,
  SearchOutlined,
  CrownOutlined,
  EyeOutlined,
  EyeInvisibleOutlined,
  ImportOutlined,
  DownloadOutlined,
  TagsOutlined,
  TagOutlined,
  LoginOutlined,
  PoweroffOutlined,
  DeleteOutlined,
} from '@ant-design/icons';
import {
  getAccounts,
  deleteAccount,
  getTags,
  importAccounts,
  getBrowserProfiles,
  createBrowserProfile,
  launchBrowser,
  stopBrowser,
  markAccountUnusable,
  clearAccountStatus,
  batchUpdateTags,
  batchUpdateRole,
  exportRt,
  getGroupList,
  healthCheck,
  antigravityCheck,
  pullToGroup,
} from '@/api';
import type { Group } from '@/types';
import { downloadTextFile, tierLabel } from '@/utils/subscription';
import { createAccountTableColumns, SELECTION_COLUMN_WIDTH } from '@/features/accountsTableColumns';
import { createDefaultBrowserProfile } from '@/features/browser/browserProfileDefaults';
import {
  buildBrowserRuntimeState,
  updateLoadingAccountSet,
  updateRunningAccountSet,
} from '@/features/browser/runtime';
import type { Account, Tag } from '@/types';
import { getErrorMessage } from '@/utils/http';
import AccountModal from '@/components/AccountModal';
import TagManageModal from '@/components/TagManageModal';
import ResizableTitle from '@/components/ResizableTitle';
import { generateTOTP } from '@/utils/totp';
import { downloadAccountsTxt } from '@/utils/exportAccount';
import { useAutomation, useAutomationEvents } from '@/contexts/automationContext';

const { Text } = Typography;

// v2: 重命名 key 强制清掉旧版本残留 (存过被拖宽到异常值的列宽, 视觉上会出现错位的 resize handle / 空白边界)
const COLUMN_WIDTHS_STORAGE_KEY = 'accops:accounts-column-widths-v2';
const LEGACY_COLUMN_WIDTHS_KEYS = ['accops:accounts-column-widths'];
// localStorage 中保存的列宽超过默认值此倍数视为误拖, 回落默认值, 防止视觉异常
const MAX_COLUMN_WIDTH_FACTOR = 3;

const AccountsPage: React.FC = () => {
  const { message: msg } = App.useApp();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(false);
  const [modalVisible, setModalVisible] = useState(false);
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [searchText, setSearchText] = useState('');
  const [tags, setTags] = useState<Tag[]>([]);
  const [tagFilter, setTagFilter] = useState<number[]>([]);
  const [tagModalVisible, setTagModalVisible] = useState(false);
  const [masked, setMasked] = useState(false);
  const [ownerOnly, setOwnerOnly] = useState(false);
  const [roleFilter, setRoleFilter] = useState('');
  const [loginFilter, setLoginFilter] = useState('');
  const [importRole, setImportRole] = useState('');
  const [importReport, setImportReport] = useState<string[]>([]);
  const [pullVisible, setPullVisible] = useState(false);
  const [pullGroups, setPullGroups] = useState<Group[]>([]);
  const [pullGroupId, setPullGroupId] = useState<number | undefined>(undefined);
  const [pullCount, setPullCount] = useState(5);
  const [pullAutoRt, setPullAutoRt] = useState(true);
  const [pullLoading, setPullLoading] = useState(false);
  const [exportRtVisible, setExportRtVisible] = useState(false);
  const [exportRtFormat, setExportRtFormat] = useState('email_rt');
  const [exportRtScope, setExportRtScope] = useState('selected');
  const [healthLoading, setHealthLoading] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [total, setTotal] = useState(0);
  const [sortField, setSortField] = useState('created_at');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');

  // 导入
  const [importVisible, setImportVisible] = useState(false);
  const [importText, setImportText] = useState('');
  const [importLoading, setImportLoading] = useState(false);

  // 浏览器状态
  const [browserRunning, setBrowserRunning] = useState<Set<number>>(new Set());
  const [browserLoading, setBrowserLoading] = useState<Set<number>>(new Set());
  const [profileMap, setProfileMap] = useState<Record<number, number>>({});

  // 批量导出
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);
  // 跨页保留选中账号的完整信息（解决后端分页导致 accounts 只含当前页的问题）
  const [selectedAccountsMap, setSelectedAccountsMap] = useState<Map<number, Account>>(() => new Map());

  // 批量登录队列 (并发上限 50, 完成一个补一个)
  const [batchLoginProgress, setBatchLoginProgress] = useState<{ done: number; total: number; success: number; fail: number } | null>(null);
  const batchQueueRef = useRef<{ queue: Account[]; active: Set<number>; startedAt: Map<number, number>; total: number; done: number; success: number; fail: number } | null>(null);

  // 批量标签
  const [batchTagVisible, setBatchTagVisible] = useState(false);
  const [batchTagIds, setBatchTagIds] = useState<number[]>([]);
  const [batchTagMode, setBatchTagMode] = useState<'add' | 'replace' | 'remove'>('add');
  const [batchTagFromId, setBatchTagFromId] = useState<number | undefined>(undefined);
  const [batchTagLoading, setBatchTagLoading] = useState(false);


  const { execute: executeAutomation } = useAutomation();
  useAutomationEvents({
    onSuccess: (_opKey, _message, accountId) => {
      void loadAccounts();
      advanceBatchQueue(accountId, true);
    },
    onFail: (_opKey, _message, accountId) => {
      void loadAccounts();
      advanceBatchQueue(accountId, false);
    },
    onError: (_opKey, _message, accountId) => {
      advanceBatchQueue(accountId, false);
    },
  });

  const loadAccounts = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await getAccounts({
        search: searchText,
        page: currentPage,
        pageSize,
        ownerOnly,
        sortBy: sortField,
        sortOrder,
        tagIds: tagFilter,
        role: roleFilter || undefined,
        loginStatus: loginFilter || undefined,
      });
      setAccounts(data.accounts);
      setTotal(data.total);
    } catch {
      msg.error('加载账号失败');
    } finally {
      setLoading(false);
    }
  }, [currentPage, loginFilter, msg, ownerOnly, pageSize, roleFilter, searchText, sortField, sortOrder, tagFilter]);

  const loadTags = useCallback(async () => {
    try {
      const { data } = await getTags();
      setTags(data.tags);
    } catch { /* silent */ }
  }, []);

  const loadBrowserStatus = useCallback(async () => {
    try {
      const { data } = await getBrowserProfiles();
      const runtimeState = buildBrowserRuntimeState(data.profiles);
      setProfileMap(runtimeState.profileMap);
      setBrowserRunning(runtimeState.runningAccountIds);
    } catch { /* silent */ }
  }, []);

  useEffect(() => {
    void loadAccounts();
    void loadTags();
  }, [loadAccounts, loadTags]);

  useEffect(() => {
    void loadBrowserStatus();
  }, [loadBrowserStatus]);

  // 有账号登录中时每 5 秒自动刷新状态 (刷新页面后也能跟上进度)
  useEffect(() => {
    if (!batchLoginProgress && !accounts.some((a) => a.login_status === 'logging')) return;
    const timer = setInterval(() => {
      void loadAccounts(); void loadBrowserStatus();
      const batch = batchQueueRef.current;
      if (batch) {
        const now = Date.now();
        for (const [id, t] of [...batch.startedAt]) {
          if (now - t > 8 * 60 * 1000) { msg.warning(`账号 #${id} 登录超过8分钟未返回, 按失败跳过`); advanceBatchQueue(id, false); }
        }
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [accounts, batchLoginProgress, loadAccounts, loadBrowserStatus]);

  // accounts 重新加载后，用最新版本覆盖 map 中命中的条目（保证导出的是最新密码/TOTP/标签）
  useEffect(() => {
    if (selectedRowKeys.length === 0) return;
    setSelectedAccountsMap((prev) => {
      if (prev.size === 0) return prev;
      const keysSet = new Set(selectedRowKeys.map(Number));
      let changed = false;
      const next = new Map(prev);
      for (const a of accounts) {
        if (keysSet.has(a.id) && next.get(a.id) !== a) {
          next.set(a.id, a);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [accounts, selectedRowKeys]);

  const handleLaunchAndLogin = async (record: Account) => {
    const accountId = record.id;
    setBrowserLoading((prev) => updateLoadingAccountSet(prev, accountId, true));
    try {
      let profileId = profileMap[accountId];
      if (!profileId) {
        const res = await createBrowserProfile(createDefaultBrowserProfile(accountId, record.email));
        profileId = res.data.id;
        setProfileMap((prev) => ({ ...prev, [accountId]: profileId }));
      }
      await launchBrowser(profileId);
      setBrowserRunning((prev) => updateRunningAccountSet(prev, accountId, true));
      msg.success('浏览器已启动，开始自动登录...');

      // 通过 WebSocket 触发自动登录（不显示日志）
      executeAutomation(accountId, 'login');
      return true;
    } catch (error: unknown) {
      msg.error(getErrorMessage(error, '启动失败'));
      return false;
    } finally {
      setBrowserLoading((prev) => updateLoadingAccountSet(prev, accountId, false));
    }
  };

  const handleStopBrowser = async (accountId: number) => {
    const profileId = profileMap[accountId];
    if (!profileId) return;
    setBrowserLoading((prev) => updateLoadingAccountSet(prev, accountId, true));
    try {
      await stopBrowser(profileId);
      setBrowserRunning((prev) => updateRunningAccountSet(prev, accountId, false));
      msg.success('浏览器已停止');
    } catch (error: unknown) {
      msg.error(getErrorMessage(error, '停止失败'));
    } finally {
      setBrowserLoading((prev) => updateLoadingAccountSet(prev, accountId, false));
    }
  };

  const getSelectedAccounts = (): Account[] => {
    const list: Account[] = [];
    for (const key of selectedRowKeys) {
      const acc = selectedAccountsMap.get(Number(key)) ?? accounts.find((a) => a.id === Number(key));
      if (acc) list.push(acc);
    }
    return list;
  };

  const pumpBatchQueue = () => {
    const batch = batchQueueRef.current;
    if (!batch) return;
    while (batch.active.size < 50 && batch.queue.length > 0) {
      const record = batch.queue.shift()!;
      batch.active.add(record.id); batch.startedAt.set(record.id, Date.now());
      void handleLaunchAndLogin(record).then((launched) => {
        if (!launched) advanceBatchQueue(record.id, false);
      });
    }
    setBatchLoginProgress({ done: batch.done, total: batch.total, success: batch.success, fail: batch.fail });
    if (batch.done >= batch.total) {
      msg.success(`批量登录完成: 成功 ${batch.success} / 失败 ${batch.fail}`);
      batchQueueRef.current = null;
      setBatchLoginProgress(null);
      void loadAccounts();
      void loadBrowserStatus();
    }
  };

  const advanceBatchQueue = (accountId: number, success: boolean) => {
    const batch = batchQueueRef.current;
    if (!batch || !batch.active.has(accountId)) return;
    batch.active.delete(accountId); batch.startedAt.delete(accountId);
    batch.done += 1;
    if (success) batch.success += 1; else batch.fail += 1;
    pumpBatchQueue();
  };

  const handleBatchLogin = () => {
    const selected = getSelectedAccounts();
    if (selected.length === 0) { msg.warning('请先勾选账号'); return; }
    if (batchQueueRef.current) { msg.warning('批量登录正在进行中'); return; }
    batchQueueRef.current = { queue: [...selected], active: new Set(), startedAt: new Map(), total: selected.length, done: 0, success: 0, fail: 0 };
    msg.info(`开始批量登录 ${selected.length} 个账号 (并发 50)`);
    pumpBatchQueue();
  };

  const handleStopBatchQueue = () => {
    const batch = batchQueueRef.current;
    if (!batch) return;
    batch.queue = [];
    batch.total = batch.done + batch.active.size;
    msg.info('已停止排队, 正在登录的会跑完');
    pumpBatchQueue();
  };

  const handleBatchStopBrowsers = async () => {
    const selected = getSelectedAccounts();
    let stopped = 0;
    for (const acc of selected) {
      const profileId = profileMap[acc.id];
      if (!profileId || !browserRunning.has(acc.id)) continue;
      try { await stopBrowser(profileId); stopped += 1; } catch { /* ignore */ }
    }
    msg.success(`已关闭 ${stopped} 个浏览器`);
    void loadBrowserStatus();
  };

  const handleBatchDelete = () => {
    const selected = getSelectedAccounts();
    if (selected.length === 0) { msg.warning('请先勾选账号'); return; }
    Modal.confirm({
      title: `批量删除 ${selected.length} 个账号`,
      content: '删除后账号及其浏览器配置将一并移除, 不可恢复。确定删除?',
      okText: '删除', okType: 'danger', cancelText: '取消',
      onOk: async () => {
        let ok = 0;
        for (const acc of selected) {
          try { await deleteAccount(acc.id); ok += 1; } catch { /* ignore */ }
        }
        msg.success(`已删除 ${ok} 个账号`);
        setSelectedRowKeys([]);
        setSelectedAccountsMap(new Map());
        void loadAccounts();
        void loadBrowserStatus();
      },
    });
  };

  const handleAdd = () => { setEditingAccount(null); setModalVisible(true); };
  const handleEdit = (record: Account) => { setEditingAccount(record); setModalVisible(true); };
  const handleDelete = (id: number) => {
    Modal.confirm({
      title: '确认删除', content: '确定要删除这个账号吗？',
      okText: '删除', okType: 'danger', cancelText: '取消',
      onOk: async () => {
        try {
          await deleteAccount(id);
          msg.success('已删除');
          setSelectedRowKeys((prev) => prev.filter((k) => Number(k) !== id));
          setSelectedAccountsMap((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Map(prev);
            next.delete(id);
            return next;
          });
          void loadAccounts();
        } catch { msg.error('删除失败'); }
      },
    });
  };

  const handleMarkUnusable = async (id: number) => {
    try {
      await markAccountUnusable(id);
      msg.success('已标记为无法使用');
      void loadAccounts();
    } catch (error: unknown) {
      msg.error(getErrorMessage(error, '标记失败'));
    }
  };

  const handleClearStatus = async (id: number) => {
    try {
      await clearAccountStatus(id);
      msg.success('已恢复正常状态');
      void loadAccounts();
    } catch (error: unknown) {
      msg.error(getErrorMessage(error, '操作失败'));
    }
  };

  const writeClipboard = (text: string, successMsg: string) => {
    navigator.clipboard.writeText(text).then(
      () => msg.success(successMsg),
      () => msg.error('复制失败，请检查浏览器剪贴板权限'),
    );
  };

  const copyToClipboard = (text: string, label: string) => {
    writeClipboard(text, `${label}已复制`);
  };

  const copyFullAccount = (record: Account) => {
    const parts = [record.email, record.password, record.recovery_email || '', record.totp_secret || ''];
    writeClipboard(parts.join('----'), '账号信息已复制');
  };

  const copyTOTPCode = (secret: string) => {
    try {
      const { code } = generateTOTP(secret);
      writeClipboard(code, `2FA 验证码已复制: ${code}`);
    } catch {
      msg.error('生成验证码失败');
    }
  };

  const handleExportSingle = (account: Account) => {
    downloadAccountsTxt([account]);
    msg.success('已导出 1 个账号');
  };

  const handleExportSelected = () => {
    const selected: Account[] = [];
    for (const key of selectedRowKeys) {
      const acc = selectedAccountsMap.get(Number(key));
      if (acc) selected.push(acc);
    }
    if (selected.length === 0) {
      msg.warning('请先勾选要导出的账号');
      return;
    }
    downloadAccountsTxt(selected);
    const missing = selectedRowKeys.length - selected.length;
    if (missing > 0) {
      msg.warning(`已导出 ${selected.length} 个，另有 ${missing} 个无法定位（已被删除？）`);
    } else {
      msg.success(`已导出 ${selected.length} 个账号`);
    }
  };

  const handleBatchRole = async (role: string) => {
    const ids = selectedRowKeys.map(Number);
    if (ids.length === 0) { msg.warning('请先勾选账号'); return; }
    try {
      const { data } = await batchUpdateRole(ids, role);
      msg.success(data.message);
      void loadAccounts();
    } catch (error: unknown) { msg.error(getErrorMessage(error, '改角色失败')); }
  };

  const [agChecking, setAgChecking] = useState(false);
  const handleAntigravityCheck = async () => {
    setAgChecking(true);
    try {
      const ids = selectedRowKeys.length > 0 ? selectedRowKeys.map(Number) : undefined;
      const { data } = await antigravityCheck(ids);
      msg.success(`反重力检测 ${data.total} 个: 正常 ${data.ok} / 额度满 ${data.quota_full} / 待验证 ${data.need_validation} / 已封禁 ${data.banned} / RT失效 ${data.rt_invalid} / 异常 ${data.error}`);
      void loadAccounts();
    } catch (error: unknown) { msg.error(getErrorMessage(error, '检测失败')); }
    finally { setAgChecking(false); }
  };

  const openPullModal = async () => {
    if (selectedRowKeys.length === 0) { msg.warning('请先勾选白号'); return; }
    try {
      const { data } = await getGroupList();
      setPullGroups(data.groups);
      setPullCount(Math.min(selectedRowKeys.length, 5));
      setPullVisible(true);
    } catch { msg.error('加载家庭组失败'); }
  };

  const handlePull = async () => {
    if (!pullGroupId) { msg.warning('请选择目标家庭组'); return; }
    const ids = selectedRowKeys.map(Number).slice(0, Math.max(pullCount, 1));
    setPullLoading(true);
    try {
      const { data } = await pullToGroup(pullGroupId, ids, pullAutoRt);
      const lines = [
        `拉组成功 ${data.success_count} / 失败 ${data.fail_count}`,
        ...data.blocked.map((b) => `拦截 ${b.email}: ${b.reason}`),
        ...data.results.filter((r) => !r.success).map((r) => `失败 ${r.email} (${r.stage}): ${r.error}`),
        ...data.rt_results.map((r) => r.success ? `RT✓ ${r.email || r.id}` : `取RT失败 ${r.email || r.id}: ${r.error}`),
      ];
      Modal.info({ title: '拉入家庭组结果', content: <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{lines.join('\n')}</pre>, width: 640 });
      setPullVisible(false);
      void loadAccounts();
    } catch (error: unknown) { msg.error(getErrorMessage(error, '拉组失败')); }
    finally { setPullLoading(false); }
  };

  const handleExportRt = async () => {
    try {
      const payload = exportRtScope === 'selected'
        ? { format: exportRtFormat, account_ids: selectedRowKeys.map(Number) }
        : { format: exportRtFormat, role: exportRtScope };
      if (exportRtScope === 'selected' && selectedRowKeys.length === 0) { msg.warning('请先勾选账号'); return; }
      const { data } = await exportRt(payload);
      if (data.exported > 0) downloadTextFile(data.filename, data.content);
      msg[data.exported > 0 ? 'success' : 'warning'](`已导出 ${data.exported} 条 RT, 跳过无RT ${data.skipped} 条`);
      setExportRtVisible(false);
    } catch (error: unknown) { msg.error(getErrorMessage(error, '导出RT失败')); }
  };

  const handleHealthCheck = async () => {
    setHealthLoading(true);
    try {
      const ids = selectedRowKeys.length > 0 ? selectedRowKeys.map(Number) : undefined;
      const { data } = await healthCheck(ids);
      msg.success(`巡检 ${data.total} 个: 正常 ${data.ok}, cookies过期 ${data.cookies_expired}, 失效 ${data.invalid}, 异常 ${data.error}`);
      void loadAccounts();
    } catch (error: unknown) { msg.error(getErrorMessage(error, '巡检失败')); }
    finally { setHealthLoading(false); }
  };

  const selectedAccountTags = useMemo(() => {
    const tagMap = new Map<number, Tag>();
    for (const key of selectedRowKeys) {
      const acc = selectedAccountsMap.get(Number(key));
      if (!acc) continue;
      for (const t of acc.tags ?? []) {
        tagMap.set(t.id, t);
      }
    }
    return Array.from(tagMap.values());
  }, [selectedAccountsMap, selectedRowKeys]);

  const handleBatchTagSubmit = async () => {
    if (batchTagIds.length === 0) {
      msg.warning('请选择标签');
      return;
    }
    if (batchTagMode === 'replace' && !batchTagFromId) {
      msg.warning('请选择要替换的原标签');
      return;
    }
    const ids = selectedRowKeys.map(Number);
    if (ids.length === 0) return;
    setBatchTagLoading(true);
    try {
      const { data } = await batchUpdateTags(ids, batchTagIds, batchTagMode, batchTagFromId);
      msg.success(data.message);
      setBatchTagVisible(false);
      setBatchTagIds([]);
      setBatchTagFromId(undefined);
      void loadAccounts();
    } catch (error: unknown) {
      msg.error(getErrorMessage(error, '操作失败'));
    } finally {
      setBatchTagLoading(false);
    }
  };

  const handleTableChange = (
    _pagination: TablePaginationConfig,
    _filters: Record<string, FilterValue | null>,
    sorter: SorterResult<Account> | SorterResult<Account>[],
  ) => {
    const s = Array.isArray(sorter) ? sorter[0] : sorter;
    if (s.field && s.order) {
      setSortField(s.field as string);
      setSortOrder(s.order === 'ascend' ? 'asc' : 'desc');
    } else {
      // 取消排序时恢复默认
      setSortField('created_at');
      setSortOrder('desc');
    }
    setCurrentPage(1);
  };

  const handleImport = async () => {
    if (!importText.trim()) { msg.warning('请输入要导入的账号信息'); return; }
    setImportLoading(true);
    try {
      const res = await importAccounts(importText, undefined, importRole);
      const data = res.data;
      const bad = (data.details || []).filter((d) => d.status !== 'success')
        .map((d) => `第${d.line_no ?? '?'}行 ${d.email || ''} ${d.status === 'skipped' ? '跳过' : '失败'}: ${d.reason || ''}`);
      setImportReport([`成功 ${data.success} / 跳过(重复) ${data.skipped} / 失败 ${data.failed}`, ...bad]);
      if (data.success > 0) msg.success(data.message);
      else if (data.skipped > 0) msg.warning(data.message);
      else msg.error(data.message);
      if (data.success > 0) void loadAccounts();
    } catch (error: unknown) {
      msg.error(getErrorMessage(error, '导入失败'));
    } finally { setImportLoading(false); }
  };

  const baseColumns = createAccountTableColumns({
    browserLoading,
    browserRunning,
    masked,
    onCopyFullAccount: copyFullAccount,
    onCopyText: copyToClipboard,
    onCopyTotpCode: copyTOTPCode,
    onDelete: handleDelete,
    onEdit: handleEdit,
    onExportAccount: handleExportSingle,
    onLaunchAndLogin: handleLaunchAndLogin,
    onStopBrowser: handleStopBrowser,
    onMarkUnusable: handleMarkUnusable,
    onClearStatus: handleClearStatus,
  });

  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(() => {
    // v1 → v2 迁移: 顺手清掉旧 key, 放在 useState 初始化函数内避免模块顶层副作用
    try {
      for (const k of LEGACY_COLUMN_WIDTHS_KEYS) localStorage.removeItem(k);
    } catch { /* ignore */ }

    const defaults: Record<string, number> = {};
    for (const col of baseColumns) {
      const key = (col as { key?: string }).key;
      const width = (col as { width?: number }).width;
      if (key && width) defaults[key] = width;
    }
    try {
      const saved = localStorage.getItem(COLUMN_WIDTHS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed === 'object' && parsed !== null) {
          const merged: Record<string, number> = { ...defaults };
          for (const [k, v] of Object.entries(parsed)) {
            if (defaults[k] === undefined) continue; // 丢弃已删除列的旧 key
            if (typeof v !== 'number' || v <= 0) continue;
            if (v > defaults[k] * MAX_COLUMN_WIDTH_FACTOR) continue; // 防误拖: 异常宽度回落默认
            merged[k] = v;
          }
          return merged;
        }
      }
    } catch { /* ignore */ }
    return defaults;
  });

  const handleColumnResize = (key: string) =>
    (_e: SyntheticEvent, { size }: ResizeCallbackData) => {
      setColumnWidths((prev) => {
        const next = { ...prev, [key]: size.width };
        try { localStorage.setItem(COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
        return next;
      });
    };

  // baseColumns 每次 render 都重建, useMemo 形同虚设; 直接计算更直白, 开销可忽略
  const validColumnKeys = new Set(
    baseColumns.map((c) => (c as { key?: string }).key).filter(Boolean) as string[],
  );
  const tableScrollX = Object.entries(columnWidths)
    .filter(([k]) => validColumnKeys.has(k))
    .reduce((sum, [, w]) => sum + w, 0) + SELECTION_COLUMN_WIDTH;

  const columns = baseColumns.map((col) => {
    const key = (col as { key?: string }).key;
    const colWithSort = {
      ...col,
      ...(key === sortField ? { sortOrder: sortOrder === 'asc' ? 'ascend' as const : 'descend' as const } : { sortOrder: undefined }),
    };
    if (!key || !columnWidths[key]) return colWithSort;
    return {
      ...colWithSort,
      width: columnWidths[key],
      onHeaderCell: () => ({
        width: columnWidths[key],
        onResize: handleColumnResize(key),
      }),
    };
  });

  const tableComponents = {
    header: { cell: ResizableTitle },
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* 工具栏 */}
      <Flex justify="space-between" align="center" style={{ marginBottom: 16, flexShrink: 0 }} wrap gap={12}>
        <Flex gap={8} wrap>
          <Input
            placeholder="搜索邮箱或备注"
            prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
            style={{ width: 220 }}
            onChange={(e) => { setSearchText(e.target.value); setCurrentPage(1); }}
            allowClear
          />
          <Select
            mode="multiple"
            placeholder="标签"
            style={{ minWidth: 180, maxWidth: 360 }}
            value={tagFilter}
            onChange={(v) => { setTagFilter(v); setCurrentPage(1); }}
            allowClear
            showSearch
            options={tags.map((t) => ({ label: t.name, value: t.id }))}
            maxTagCount="responsive"
          />
          <Select
            placeholder="角色"
            style={{ width: 110 }}
            value={roleFilter || undefined}
            onChange={(v) => { setRoleFilter(v || ''); setCurrentPage(1); }}
            allowClear
            options={[
              { label: '母号', value: 'mother' },
              { label: '白号', value: 'white' },
              { label: '成员号', value: 'member' },
            ]}
          />
          <Select
            placeholder="登录状态"
            style={{ width: 120 }}
            value={loginFilter || undefined}
            onChange={(v) => { setLoginFilter(v || ''); setCurrentPage(1); }}
            allowClear
            options={[
              { label: '已登录', value: 'success' },
              { label: '登录中', value: 'logging' },
              { label: '登录失败', value: 'failed' },
            ]}
          />
        </Flex>
        <Flex gap={8} align="center">
          <Tooltip title="添加账号">
            <Button type="text" icon={<PlusOutlined />} onClick={handleAdd} />
          </Tooltip>
          <Tooltip title="批量导入">
            <Button type="text" icon={<ImportOutlined />} onClick={() => setImportVisible(true)} />
          </Tooltip>
          <Tooltip title="管理标签">
            <Button type="text" icon={<TagsOutlined />} onClick={() => setTagModalVisible(true)} />
          </Tooltip>
          {batchLoginProgress ? (
            <>
              <Text type="secondary">批量登录 {batchLoginProgress.done}/{batchLoginProgress.total} (成功 {batchLoginProgress.success} 失败 {batchLoginProgress.fail})</Text>
              <Button size="small" danger onClick={handleStopBatchQueue}>停止排队</Button>
            </>
          ) : (
            <Button
              type={selectedRowKeys.length > 0 ? 'primary' : 'text'}
              icon={<LoginOutlined />}
              disabled={selectedRowKeys.length === 0}
              onClick={handleBatchLogin}
            >
              {selectedRowKeys.length > 0 ? `批量登录 ${selectedRowKeys.length}` : null}
            </Button>
          )}
          <Tooltip title="关闭已选账号的浏览器">
            <Button
              type="text"
              icon={<PoweroffOutlined />}
              disabled={selectedRowKeys.length === 0}
              onClick={() => void handleBatchStopBrowsers()}
            />
          </Tooltip>
          <Tooltip title="批量删除已选账号">
            <Button
              type="text"
              danger
              icon={<DeleteOutlined />}
              disabled={selectedRowKeys.length === 0}
              onClick={handleBatchDelete}
            />
          </Tooltip>
          <Tooltip title={selectedRowKeys.length === 0 ? '勾选账号后导出' : `导出已选 ${selectedRowKeys.length} 个账号 (.txt)`}>
            <Button
              type={selectedRowKeys.length > 0 ? 'primary' : 'text'}
              icon={<DownloadOutlined />}
              disabled={selectedRowKeys.length === 0}
              onClick={handleExportSelected}
              aria-label="批量导出已选账号"
            >
              {selectedRowKeys.length > 0 ? `导出 ${selectedRowKeys.length}` : null}
            </Button>
          </Tooltip>
          <Tooltip title={selectedRowKeys.length === 0 ? '勾选账号后打标签' : `为已选 ${selectedRowKeys.length} 个账号打标签`}>
            <Button
              type={selectedRowKeys.length > 0 ? 'primary' : 'text'}
              ghost={selectedRowKeys.length > 0}
              icon={<TagOutlined />}
              disabled={selectedRowKeys.length === 0}
              onClick={() => { setBatchTagIds([]); setBatchTagFromId(undefined); setBatchTagMode('add'); setBatchTagVisible(true); }}
            >
              {selectedRowKeys.length > 0 ? `标签 ${selectedRowKeys.length}` : null}
            </Button>
          </Tooltip>
          <Select
            placeholder="批量改角色"
            style={{ width: 128 }}
            value={undefined}
            disabled={selectedRowKeys.length === 0}
            onChange={(v: string) => void handleBatchRole(v ?? '')}
            options={[
              { label: '设为母号', value: 'mother' },
              { label: '设为白号', value: 'white' },
              { label: '设为成员号', value: 'member' },
              { label: '取消手动标', value: '' },
            ]}
          />
          <Button loading={agChecking} onClick={() => void handleAntigravityCheck()}>
            检测反重力{selectedRowKeys.length > 0 ? ` ${selectedRowKeys.length}` : ''}
          </Button>
          <Button disabled={selectedRowKeys.length === 0} onClick={() => void openPullModal()}>
            拉入家庭组{selectedRowKeys.length > 0 ? ` ${selectedRowKeys.length}` : ''}
          </Button>
          <Button onClick={() => setExportRtVisible(true)}>导出RT</Button>
          <Button loading={healthLoading} onClick={() => void handleHealthCheck()}>
            健康巡检{selectedRowKeys.length > 0 ? ` ${selectedRowKeys.length}` : ''}
          </Button>
          <Tooltip title={ownerOnly ? '显示全部账号' : '仅显示创建者'}>
            <Button
              type={ownerOnly ? 'primary' : 'text'}
              icon={<CrownOutlined />}
              onClick={() => { setOwnerOnly((v) => !v); setCurrentPage(1); }}
              style={ownerOnly ? { boxShadow: 'none' } : {}}
            />
          </Tooltip>
          <Tooltip title={masked ? '显示邮箱' : '隐藏邮箱'}>
            <Button type="text" icon={masked ? <EyeInvisibleOutlined /> : <EyeOutlined />} onClick={() => setMasked((v) => !v)} />
          </Tooltip>
        </Flex>
      </Flex>

      {/* 表格 */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        <Table<Account>
          className="accounts-table-excel"
          components={tableComponents}
          columns={columns}
          dataSource={accounts}
          rowKey="id"
          loading={loading}
          size="small"
          scroll={{ x: tableScrollX }}
          pagination={false}
          onChange={handleTableChange}
          rowSelection={{
            selectedRowKeys,
            preserveSelectedRowKeys: true,
            onChange: (keys, rows) => {
              setSelectedRowKeys(keys);
              setSelectedAccountsMap((prev) => {
                const next = new Map(prev);
                const keysSet = new Set(keys.map(Number));
                for (const k of Array.from(next.keys())) {
                  if (!keysSet.has(k)) next.delete(k);
                }
                for (const r of rows) {
                  if (keysSet.has(r.id)) next.set(r.id, r);
                }
                return next;
              });
            },
          }}
        />
      </div>

      {/* 分页 - 固定底部居中 */}
      <Flex justify="center" align="center" style={{ padding: '12px 0', flexShrink: 0 }}>
        <Pagination
          current={currentPage}
          pageSize={pageSize}
          total={total}
          showSizeChanger
          pageSizeOptions={['10', '20', '50', '100', '500', '1000']}
          showTotal={(t) => `共 ${t} 个账号`}
          onChange={(p, ps) => { setCurrentPage(p); setPageSize(ps); }}
          size="small"
        />
      </Flex>

      {/* 导入弹窗 */}
      <Modal
        title="批量导入账号"
        open={importVisible}
        onCancel={() => { setImportVisible(false); setImportText(''); }}
        onOk={handleImport}
        okText="导入"
        cancelText="取消"
        confirmLoading={importLoading}
        width={600}
      >
        <div style={{ marginBottom: 12 }}>
          <Text type="secondary">
            每行一个账号，字段用 <Text code>----</Text> 或 <Text code>|</Text> 分隔，智能识别字段类型：
          </Text>
          <br />
          <Text type="secondary" style={{ fontSize: 12 }}>
            含 @ → 辅助邮箱 | http(s)开头 → 链接(存备注) | 其他 → 2FA密钥
          </Text>
        </div>
        <Flex align="center" gap={8} style={{ marginBottom: 12 }}>
          <Text type="secondary">这批账号角色:</Text>
          <Select
            style={{ width: 160 }}
            value={importRole}
            onChange={setImportRole}
            options={[
              { label: '自动推导', value: '' },
              { label: '母号', value: 'mother' },
              { label: '白号', value: 'white' },
              { label: '成员号', value: 'member' },
            ]}
          />
        </Flex>
        <Input.TextArea
          rows={8}
          placeholder={`支持多种格式，例如：\nemail----密码----辅助邮箱----2FA密钥----短信链接\nemail|密码|辅助邮箱|2FA密钥|国家\nemail----密码----辅助邮箱`}
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          style={{ fontFamily: 'monospace', fontSize: 12 }}
        />
        {importText.trim() && (
          <div style={{ marginTop: 8 }}>
            <Text type="secondary">
              共 {importText.trim().split('\n').filter((l) => l.trim()).length} 条记录
            </Text>
          </div>
        )}
        {importReport.length > 0 && (
          <pre style={{ marginTop: 12, whiteSpace: 'pre-wrap', fontSize: 12, maxHeight: 200, overflow: 'auto' }}>
            {importReport.join('\n')}
          </pre>
        )}
      </Modal>

      {/* 拉入家庭组弹窗 */}
      <Modal
        title={`拉入家庭组 (已选 ${selectedRowKeys.length} 个)`}
        open={pullVisible}
        onCancel={() => setPullVisible(false)}
        onOk={() => void handlePull()}
        okText="开始拉组"
        cancelText="取消"
        confirmLoading={pullLoading}
        width={560}
      >
        <Flex vertical gap={12} style={{ marginTop: 16 }}>
          <Select
            placeholder="选择目标家庭组"
            style={{ width: '100%' }}
            value={pullGroupId}
            onChange={setPullGroupId}
            showSearch
            optionFilterProp="label"
            options={pullGroups.map((g) => {
              const main = (g.accounts || []).find((a) => a.id === g.main_account_id);
              const occupied = Math.max((g.accounts || []).length, g.member_count || 0);
              return {
                value: g.id,
                label: `${g.main_account_email || g.name} ${main ? tierLabel(main) : ''} 成员 ${occupied}/6 剩余 ${Math.max(6 - occupied, 0)}`,
              };
            })}
          />
          <Flex align="center" gap={8}>
            <Text type="secondary">拉入数量(默认拉满5):</Text>
            <Input type="number" min={1} max={5} style={{ width: 90 }} value={pullCount}
              onChange={(e) => setPullCount(Number(e.target.value) || 5)} />
            <Text type="secondary">拉完自动取RT:</Text>
            <Select style={{ width: 90 }} value={pullAutoRt ? 'on' : 'off'}
              onChange={(v) => setPullAutoRt(v === 'on')}
              options={[{ label: '开', value: 'on' }, { label: '关', value: 'off' }]} />
          </Flex>
          <Text type="secondary" style={{ fontSize: 12 }}>
            已在其他组/未登录/座位不足的号会被拦截并列出; 临时失败重试2次, 硬失败停下报告。
          </Text>
        </Flex>
      </Modal>

      {/* RT 导出弹窗 */}
      <Modal
        title="导出 RT"
        open={exportRtVisible}
        onCancel={() => setExportRtVisible(false)}
        onOk={() => void handleExportRt()}
        okText="导出"
        cancelText="取消"
      >
        <Flex vertical gap={12} style={{ marginTop: 16 }}>
          <div>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>格式</Text>
            <Radio.Group value={exportRtFormat} onChange={(e) => setExportRtFormat(e.target.value)}>
              <Radio.Button value="email_rt">邮箱----RT</Radio.Button>
              <Radio.Button value="email_password_2fa_rt">邮箱----密码----2FA----RT</Radio.Button>
              <Radio.Button value="json">完整JSON</Radio.Button>
              <Radio.Button value="rt_only">只RT</Radio.Button>
            </Radio.Group>
          </div>
          <div>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>范围</Text>
            <Radio.Group value={exportRtScope} onChange={(e) => setExportRtScope(e.target.value)}>
              <Radio.Button value="selected">勾选账号</Radio.Button>
              <Radio.Button value="mother">全部母号</Radio.Button>
              <Radio.Button value="white">全部白号</Radio.Button>
              <Radio.Button value="member">全部成员号</Radio.Button>
            </Radio.Group>
          </div>
          <Text type="secondary" style={{ fontSize: 12 }}>没取到 RT 的号跳过并计数。</Text>
        </Flex>
      </Modal>

      <AccountModal
        visible={modalVisible}
        account={editingAccount}
        tags={tags}
        onClose={() => setModalVisible(false)}
        onSuccess={() => { void loadAccounts(); }}
      />

      <TagManageModal
        visible={tagModalVisible}
        onClose={() => setTagModalVisible(false)}
        onChange={() => { void loadTags(); void loadAccounts(); }}
      />

      <Modal
        title={`批量标签 (${selectedRowKeys.length} 个账号)`}
        open={batchTagVisible}
        onCancel={() => setBatchTagVisible(false)}
        onOk={handleBatchTagSubmit}
        confirmLoading={batchTagLoading}
        okText="确认"
        destroyOnClose
      >
        <Flex vertical gap={16} style={{ marginTop: 16 }}>
          <div>
            <Text type="secondary" style={{ fontSize: 12, marginBottom: 4, display: 'block' }}>操作方式</Text>
            <Radio.Group value={batchTagMode} onChange={(e) => { setBatchTagMode(e.target.value); setBatchTagIds([]); setBatchTagFromId(undefined); }}>
              <Radio.Button value="add">追加</Radio.Button>
              <Radio.Button value="replace">替换</Radio.Button>
              <Radio.Button value="remove">移除</Radio.Button>
            </Radio.Group>
          </div>
          {batchTagMode === 'replace' ? (
            <>
              <div>
                <Text type="secondary" style={{ fontSize: 12, marginBottom: 4, display: 'block' }}>原标签（从哪个标签替换）</Text>
                <Select
                  placeholder="选择要替换掉的标签"
                  style={{ width: '100%' }}
                  value={batchTagFromId}
                  onChange={setBatchTagFromId}
                  options={selectedAccountTags.map((t) => ({ label: t.name, value: t.id }))}
                />
              </div>
              <div>
                <Text type="secondary" style={{ fontSize: 12, marginBottom: 4, display: 'block' }}>新标签（替换为）</Text>
                <Select
                  mode="multiple"
                  placeholder="选择新标签"
                  style={{ width: '100%' }}
                  value={batchTagIds}
                  onChange={setBatchTagIds}
                  options={tags.filter((t) => t.id !== batchTagFromId).map((t) => ({ label: t.name, value: t.id }))}
                />
              </div>
            </>
          ) : batchTagMode === 'remove' ? (
            <div>
              <Text type="secondary" style={{ fontSize: 12, marginBottom: 4, display: 'block' }}>选择要移除的标签</Text>
              <Select
                mode="multiple"
                placeholder="选择标签"
                style={{ width: '100%' }}
                value={batchTagIds}
                onChange={setBatchTagIds}
                options={selectedAccountTags.map((t) => ({ label: t.name, value: t.id }))}
              />
            </div>
          ) : (
            <div>
              <Text type="secondary" style={{ fontSize: 12, marginBottom: 4, display: 'block' }}>选择要添加的标签</Text>
              <Select
                mode="multiple"
                placeholder="选择标签"
                style={{ width: '100%' }}
                value={batchTagIds}
                onChange={setBatchTagIds}
                options={tags.map((t) => ({ label: t.name, value: t.id }))}
              />
            </div>
          )}
        </Flex>
      </Modal>


    </div>
  );
};

export default AccountsPage;
