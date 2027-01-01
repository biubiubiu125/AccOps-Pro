import type { Account } from '@/types'

export const TIER_LABELS: Record<string, string> = {
  free: 'Free',
  pro: 'Pro',
  ultra_5x: 'Ultra 5x',
  ultra_20x: 'Ultra 20x',
}

export const ROLE_LABELS: Record<string, string> = {
  mother: '母号',
  white: '白号',
  member: '成员号',
  '': '未分类',
}

export const ROLE_COLORS: Record<string, string> = {
  mother: 'gold',
  white: 'default',
  member: 'blue',
  '': 'default',
}

export function tierOf(acc?: Account | null): string {
  if (!acc) return ''
  if (acc.subscription_tier) return acc.subscription_tier
  if (acc.subscription_status === 'ultra') return 'ultra_5x'
  if (acc.subscription_status === 'pro') return 'pro'
  if (acc.subscription_status === 'free') return 'free'
  return ''
}

/** 如 Ultra 20x（自有）/ Ultra 20x（共享）/ Pro / Free */
export function tierLabel(acc?: Account | null): string {
  const tier = tierOf(acc)
  if (!tier) return ''
  const base = TIER_LABELS[tier] ?? tier
  if (tier === 'free') return base
  if (acc?.subscription_source === 'own') return `${base}（自有）`
  if (acc?.subscription_source === 'shared') return `${base}（共享）`
  return base
}

export function tierColor(acc?: Account | null): string {
  const tier = tierOf(acc)
  if (tier === 'ultra_20x') return 'purple'
  if (tier === 'ultra_5x') return 'geekblue'
  if (tier === 'pro') return 'cyan'
  return 'default'
}

/** 解析到期日 (2026年3月23日 / Mar 23, 2026) -> 剩余天数, 解析不了返回 null */
export function expiryDaysLeft(expiry?: string): number | null {
  if (!expiry) return null
  let d: Date | null = null
  const m = expiry.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/)
  if (m) d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  else {
    const parsed = new Date(expiry)
    if (!Number.isNaN(parsed.getTime())) d = parsed
  }
  if (!d) return null
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return Math.round((d.getTime() - today.getTime()) / 86400000)
}

export function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}
