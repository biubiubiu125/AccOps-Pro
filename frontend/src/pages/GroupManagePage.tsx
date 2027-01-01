import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  App, Card, Button, Modal, Form, Input, Select, Tag, Typography, Flex,
  Dropdown, Empty, Spin, Row, Col, Tooltip, Radio,
} from 'antd';
import { theme as antTheme } from 'antd';
import {
  PlusOutlined, EditOutlined, DeleteOutlined, MoreOutlined, TeamOutlined,
  EyeOutlined, EyeInvisibleOutlined, SearchOutlined, ClockCircleOutlined,
  CrownOutlined, DownloadOutlined, ReloadOutlined, UserAddOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import {
  getGroupList, createGroup, updateGroup, deleteGroup, addAccountToGroup,
  setMainAccount, getAccounts, getGroupSummary, pullToGroup, exportRt, discoverFamily,
} from '@/api';
import type { Group, Account } from '@/types';
import type { GroupSummary } from '@/api/groups';
import { getErrorMessage } from '@/utils/http';
import { maskEmail } from '@/utils/mask';
import { downloadTextFile, expiryDaysLeft, tierColor, tierLabel } from '@/utils/subscription';

const { TextArea } = Input;
const { Text } = Typography;

type GroupFilter = 'all' | 'free' | 'full' | 'expiring' | 'invalid';

function groupMeta(group: Group) {
  const accounts = group.accounts || [];
  const main = accounts.find((a) => a.id === group.main_account_id);
  const subs = accounts.filter((a) => a.id !== group.main_account_id);
  const occupied = Math.max(accounts.length, group.member_count || 0);
  const days = expiryDaysLeft(main?.subscription_expiry);
  const hasInvalid = subs.some((a) => a.status === 'unusable' || (a.health_status && a.health_status !== 'ok'));
  const expired = days !== null && days < 0;
  const expiring = days !== null && days >= 0 && days <= 7;
  return { main, subs, occupied, remaining: Math.max(6 - occupied, 0), days, hasInvalid, expired, expiring };
}

const GroupManagePage: React.FC = () => {
  const { message } = App.useApp();
  const { token } = antTheme.useToken();
  const navigate = useNavigate();
  const [groups, setGroups] = useState<Group[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [summary, setSummary] = useState<GroupSummary | null>(null);
  const [filter, setFilter] = useState<GroupFilter>('all');
  const [loading, setLoading] = useState(false);
  const [modalVisible, setModalVisible] = useState(false);
  const [editingGroup, setEditingGroup] = useState<Group | null>(null);
  const [masked, setMasked] = useState(false);
  const [form] = Form.useForm();
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadIdRef = useRef(0);
  // 添加成员
  const [addGroup, setAddGroup] = useState<Group | null>(null);
  const [addIds, setAddIds] = useState<number[]>([]);
  const [addAutoRt, setAddAutoRt] = useState(true);
  const [addLoading, setAddLoading] = useState(false);
  const [syncingId, setSyncingId] = useState<number | null>(null);
  // 导出RT
  const [exportGroup, setExportGroup] = useState<Group | null>(null);
  const [exportFormat, setExportFormat] = useState('email_rt');

  const loadGroups = useCallback(async (search?: string) => {
    const id = ++loadIdRef.current;
    setLoading(true);
    try {
      const { data } = await getGroupList(search || undefined);
      if (loadIdRef.current === id) setGroups(data.groups);
    } catch {
      if (loadIdRef.current === id) message.error('加载分组失败');
    } finally {
      if (loadIdRef.current === id) setLoading(false);
    }
  }, [message]);

  const loadAccounts = useCallback(async () => {
    try {
      const { data } = await getAccounts({ page: 1, pageSize: 999 });
      setAccounts(data.accounts);
    } catch {
      message.error('加载账号失败');
    }
  }, [message]);

  const loadSummary = useCallback(async () => {
    try {
      const { data } = await getGroupSummary();
      setSummary(data);
    } catch { /* silent */ }
  }, []);

  const reloadAll = useCallback(() => {
    void loadGroups(); void loadAccounts(); void loadSummary();
  }, [loadAccounts, loadGroups, loadSummary]);

  useEffect(() => { reloadAll(); }, [reloadAll]);
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const handleSearchChange = (value: string) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void loadGroups(value), 300);
  };

  const visibleGroups = useMemo(() => {
    const withMeta = groups.map((g) => ({ g, meta: groupMeta(g) }));
    const filtered = withMeta.filter(({ meta }) => {
      if (filter === 'free') return meta.remaining > 0;
      if (filter === 'full') return meta.remaining <= 0;
      if (filter === 'expiring') return meta.expiring || meta.expired;
      if (filter === 'invalid') return meta.hasInvalid;
      return true;
    });
    // 有问题的组排前面: 过期/失效 > 快到期 > 其余
    const rank = (m: ReturnType<typeof groupMeta>) =>
      m.expired || m.hasInvalid ? 0 : m.expiring ? 1 : 2;
    return filtered.sort((a, b) => rank(a.meta) - rank(b.meta)).map(({ g }) => g);
  }, [filter, groups]);

  const whitePool = useMemo(
    () => accounts.filter((a) => !a.family_group_id && a.role !== 'mother'),
    [accounts],
  );

  const handleAdd = () => { setEditingGroup(null); form.resetFields(); setModalVisible(true); };
  const handleEdit = (group: Group) => { setEditingGroup(group); form.setFieldsValue(group); setModalVisible(true); };

  const handleDelete = (id: number) => {
    Modal.confirm({
      title: '确认删除', content: '确定要删除这个分组吗？组内账号不会被删除。',
      okText: '删除', okType: 'danger', cancelText: '取消',
      onOk: async () => {
        try { await deleteGroup(id); message.success('分组已删除'); reloadAll(); }
        catch { message.error('删除失败'); }
      },
    });
  };

  const handleSubmit = async () => {
    try {
      const values = await form.validateFields();
      if (editingGroup) {
        await updateGroup(editingGroup.id, values);
        message.success('分组更新成功');
      } else {
        if (!values.main_account_id) { message.error('请选择主号'); return; }
        const mainAccount = accounts.find((acc) => acc.id === values.main_account_id);
        if (!mainAccount) { message.error('主号不存在'); return; }
        const { data } = await createGroup({ name: mainAccount.email, notes: values.notes || '' });
        await addAccountToGroup(data.id, values.main_account_id);
        await setMainAccount(data.id, values.main_account_id);
        message.success('分组创建成功');
      }
      setModalVisible(false);
      reloadAll();
    } catch (error: unknown) {
      message.error(getErrorMessage(error, '保存失败'));
    }
  };

  const handleAddMembers = async () => {
    if (!addGroup || addIds.length === 0) { message.warning('请选择白号'); return; }
    setAddLoading(true);
    try {
      const { data } = await pullToGroup(addGroup.id, addIds, addAutoRt);
      const lines = [
        `拉组成功 ${data.success_count} / 失败 ${data.fail_count}`,
        ...data.blocked.map((b) => `拦截 ${b.email}: ${b.reason}`),
        ...data.results.filter((r) => !r.success).map((r) => `失败 ${r.email} (${r.stage}): ${r.error}`),
        ...data.rt_results.map((r) => r.success ? `RT✓ ${r.email || r.id}` : `取RT失败 ${r.email || r.id}: ${r.error}`),
      ];
      Modal.info({ title: '添加成员结果', content: <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{lines.join('\n')}</pre>, width: 640 });
      setAddGroup(null); setAddIds([]);
      reloadAll();
    } catch (error: unknown) { message.error(getErrorMessage(error, '拉组失败')); }
    finally { setAddLoading(false); }
  };

  const handleSync = async (group: Group) => {
    if (!group.main_account_id) { message.warning('该组没有母号'); return; }
    setSyncingId(group.id);
    try {
      const { data } = await discoverFamily(group.main_account_id);
      message[data.success ? 'success' : 'warning'](data.message || '同步完成');
      reloadAll();
    } catch (error: unknown) { message.error(getErrorMessage(error, '同步失败')); }
    finally { setSyncingId(null); }
  };

  const handleExport = async () => {
    if (!exportGroup) return;
    try {
      const { data } = await exportRt({ format: exportFormat, group_id: exportGroup.id });
      if (data.exported > 0) downloadTextFile(data.filename, data.content);
      message[data.exported > 0 ? 'success' : 'warning'](`已导出 ${data.exported} 条 RT, 跳过无RT ${data.skipped} 条`);
      setExportGroup(null);
    } catch (error: unknown) { message.error(getErrorMessage(error, '导出失败')); }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <Flex justify="space-between" align="center" style={{ marginBottom: 12, flexShrink: 0 }} wrap gap={12}>
        <Flex gap={8} wrap align="center">
          <Input
            placeholder="搜索邮箱（支持搜子号）"
            prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
            style={{ width: 260 }}
            onChange={(e) => handleSearchChange(e.target.value)}
            allowClear
          />
          <Select
            style={{ width: 140 }}
            value={filter}
            onChange={setFilter}
            options={[
              { label: '全部组', value: 'all' },
              { label: '有空位', value: 'free' },
              { label: '已满', value: 'full' },
              { label: '快到期', value: 'expiring' },
              { label: '有失效成员', value: 'invalid' },
            ]}
          />
        </Flex>
        <Flex gap={8} align="center">
          <Button type="primary" icon={<PlusOutlined />} onClick={handleAdd}>创建分组</Button>
          <Tooltip title={masked ? '显示邮箱' : '隐藏邮箱'}>
            <Button type="text" icon={masked ? <EyeInvisibleOutlined /> : <EyeOutlined />}
              onClick={() => setMasked((v) => !v)} />
          </Tooltip>
        </Flex>
      </Flex>

      {summary && (
        <Flex gap={16} wrap style={{ marginBottom: 12, flexShrink: 0 }}>
          <Text type="secondary">共 {summary.group_count} 个组</Text>
          <Text type="secondary">母号 {summary.mother_count}</Text>
          <Text type="secondary">成员 {summary.member_count}</Text>
          <Text type="secondary">空位 {summary.free_seats}</Text>
          <Text type="secondary">白号库存 {summary.white_count}（已登录 {summary.white_logged_in}）</Text>
        </Flex>
      )}

      <div style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', minHeight: 0 }}>
        <Spin spinning={loading}>
          {visibleGroups.length === 0 && !loading ? (
            <Empty description="暂无分组" style={{ marginTop: 60 }} />
          ) : (
            <Row gutter={[16, 16]}>
              {visibleGroups.map((group) => {
                const meta = groupMeta(group);
                const borderColor = meta.expired || meta.hasInvalid
                  ? '#ff4d4f' : meta.expiring ? '#faad14' : token.colorBorderSecondary;
                return (
                  <Col key={group.id} xs={24} sm={12} lg={8} xl={6}>
                    <Card
                      size="small" className="hover-card" hoverable
                      onClick={() => navigate(`/groups/${group.id}`)}
                      style={{ borderRadius: 12, border: `1px solid ${borderColor}`, height: '100%', cursor: 'pointer' }}
                      styles={{ body: { padding: '16px 16px 12px' } }}
                    >
                      <Flex justify="space-between" align="flex-start" style={{ marginBottom: 8 }}>
                        <Flex align="center" gap={8} style={{ flex: 1, minWidth: 0 }}>
                          <TeamOutlined style={{ color: '#722ed1', fontSize: 18, flexShrink: 0 }} />
                          <Tooltip title={group.main_account_email || group.name}>
                            <Text strong ellipsis style={{ fontSize: 13 }}>
                              <CrownOutlined style={{ color: '#faad14', marginRight: 4 }} />
                              {masked && (group.main_account_email || group.name).includes('@')
                                ? maskEmail(group.main_account_email || group.name)
                                : (group.main_account_email || group.name)}
                            </Text>
                          </Tooltip>
                        </Flex>
                        <Dropdown
                          menu={{
                            items: [
                              { key: 'edit', icon: <EditOutlined />, label: '编辑',
                                onClick: (e) => { e.domEvent.stopPropagation(); handleEdit(group); } },
                              { type: 'divider' },
                              { key: 'delete', icon: <DeleteOutlined />, label: '删除', danger: true,
                                onClick: (e) => { e.domEvent.stopPropagation(); handleDelete(group.id); } },
                            ],
                          }}
                          trigger={['click']}
                        >
                          <Button type="text" size="small" icon={<MoreOutlined style={{ color: '#8c8c8c' }} />}
                            onClick={(e) => e.stopPropagation()} />
                        </Dropdown>
                      </Flex>

                      <Flex gap={6} align="center" wrap style={{ marginBottom: 6 }}>
                        {meta.main && tierLabel(meta.main) && (
                          <Tag color={tierColor(meta.main)} style={{ margin: 0, fontSize: 11 }}>{tierLabel(meta.main)}</Tag>
                        )}
                        <Text style={{ fontSize: 13, letterSpacing: 2 }} title={`座位 ${meta.occupied}/6`}>
                          {'●'.repeat(Math.min(meta.occupied, 6))}{'○'.repeat(meta.remaining)}
                        </Text>
                        <Text type="secondary" style={{ fontSize: 12 }}>{meta.occupied}/6</Text>
                      </Flex>
                      {meta.main?.subscription_expiry && (
                        <Text style={{
                          fontSize: 12, display: 'block', marginBottom: 8,
                          color: meta.expired || (meta.days !== null && meta.days <= 3) ? '#cf1322'
                            : meta.expiring ? '#d48806' : '#8c8c8c',
                        }}>
                          到期 {meta.main.subscription_expiry}
                          {meta.days !== null ? `（剩 ${meta.days} 天）` : ''}
                        </Text>
                      )}

                      <Flex vertical gap={3} style={{ marginBottom: 10 }}>
                        {meta.subs.length === 0 && (
                          <Text type="secondary" style={{ fontSize: 11 }}>暂无成员</Text>
                        )}
                        {meta.subs.map((acc) => {
                          const invalid = acc.status === 'unusable' || (acc.health_status && acc.health_status !== 'ok');
                          return (
                            <Text key={acc.id} ellipsis
                              style={{ fontSize: 11, paddingLeft: 4, color: invalid ? '#cf1322' : undefined }}
                              type={invalid ? undefined : 'secondary'}>
                              {acc.is_family_pending
                                ? <ClockCircleOutlined style={{ marginRight: 4, fontSize: 10, color: '#fa8c16' }} />
                                : null}
                              {masked ? maskEmail(acc.email) : acc.email}
                              {acc.is_family_pending && <span style={{ color: '#fa8c16', marginLeft: 4 }}>待接受</span>}
                              {invalid && <span style={{ marginLeft: 4 }}>已失效</span>}
                              {!acc.is_family_pending && !invalid && (
                                <span style={{ marginLeft: 4, color: '#52c41a' }}>
                                  已加入{acc.has_oauth_credential ? ' RT✓' : ''}
                                </span>
                              )}
                            </Text>
                          );
                        })}
                      </Flex>

                      {group.notes && (
                        <Text type="secondary" ellipsis style={{ fontSize: 11, display: 'block', marginBottom: 8 }}>
                          {group.notes}
                        </Text>
                      )}

                      <Flex gap={6} onClick={(e) => e.stopPropagation()}>
                        <Button size="small" icon={<UserAddOutlined />} disabled={meta.remaining <= 0}
                          onClick={() => { setAddGroup(group); setAddIds([]); }}>
                          添加成员
                        </Button>
                        <Button size="small" icon={<ReloadOutlined />} loading={syncingId === group.id}
                          onClick={() => void handleSync(group)}>
                          同步状态
                        </Button>
                        <Button size="small" icon={<DownloadOutlined />} onClick={() => setExportGroup(group)}>
                          导出
                        </Button>
                      </Flex>
                    </Card>
                  </Col>
                );
              })}
            </Row>
          )}
        </Spin>
      </div>

      <Modal
        title={editingGroup ? '编辑分组' : '创建分组'}
        open={modalVisible}
        onCancel={() => setModalVisible(false)}
        onOk={handleSubmit}
        okText="保存" cancelText="取消"
      >
        <Form form={form} layout="vertical" style={{ marginTop: 16 }}>
          {editingGroup && (
            <Form.Item name="name" label="分组名称" rules={[{ required: true, message: '请输入分组名称' }]}>
              <Input placeholder="如: 工作账号组" />
            </Form.Item>
          )}
          {!editingGroup && (
            <Form.Item name="main_account_id" label="选择主号" rules={[{ required: true, message: '请选择主号' }]}>
              <Select placeholder="选择一个账号作为主号" showSearch optionFilterProp="label"
                options={accounts.filter((acc) => !acc.family_group_id)
                  .map((acc) => ({ label: acc.email, value: acc.id }))} />
            </Form.Item>
          )}
          <Form.Item name="notes" label="备注">
            <TextArea rows={3} placeholder="其他信息..." />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={addGroup ? `添加成员到 ${addGroup.main_account_email || addGroup.name}` : '添加成员'}
        open={!!addGroup}
        onCancel={() => setAddGroup(null)}
        onOk={() => void handleAddMembers()}
        okText="开始拉组" cancelText="取消"
        confirmLoading={addLoading}
        width={560}
      >
        <Flex vertical gap={12} style={{ marginTop: 16 }}>
          <Select
            mode="multiple"
            placeholder="从白号池选择 (未登录的会被拦截)"
            style={{ width: '100%' }}
            value={addIds}
            onChange={setAddIds}
            showSearch
            optionFilterProp="label"
            options={whitePool.map((a) => ({
              value: a.id,
              label: `${a.email}${a.login_status === 'success' ? ' (已登录)' : ''}`,
            }))}
          />
          <Flex align="center" gap={8}>
            <Text type="secondary">拉完自动取RT:</Text>
            <Select style={{ width: 90 }} value={addAutoRt ? 'on' : 'off'}
              onChange={(v) => setAddAutoRt(v === 'on')}
              options={[{ label: '开', value: 'on' }, { label: '关', value: 'off' }]} />
          </Flex>
        </Flex>
      </Modal>

      <Modal
        title="导出本组 RT"
        open={!!exportGroup}
        onCancel={() => setExportGroup(null)}
        onOk={() => void handleExport()}
        okText="导出" cancelText="取消"
      >
        <Radio.Group value={exportFormat} onChange={(e) => setExportFormat(e.target.value)} style={{ marginTop: 16 }}>
          <Radio.Button value="email_rt">邮箱----RT</Radio.Button>
          <Radio.Button value="email_password_2fa_rt">邮箱----密码----2FA----RT</Radio.Button>
          <Radio.Button value="json">完整JSON</Radio.Button>
          <Radio.Button value="rt_only">只RT</Radio.Button>
        </Radio.Group>
      </Modal>
    </div>
  );
};

export default GroupManagePage;
