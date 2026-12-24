/** Native-Connectors presentation for the MCP view: read-only ownership and host runtime status. */
import * as React from 'react'
import { Badge, Button, Callout } from '../components.js'
import { copy } from './mcp-helpers.js'
import type { NativeMcpStatus, ViewProps } from '../types.js'

function tone(state: string): 'on' | 'off' | 'warn' | 'danger' {
  if (state === 'connected') return 'on'
  if (state === 'failed' || state === 'closed') return 'danger'
  if (state === 'disabled') return 'off'
  return 'warn'
}

function label(lang: ViewProps['lang'], status: NativeMcpStatus): string {
  const names: Record<string, [string, string]> = {
    connected: ['已连接', 'Connected'],
    connecting: ['连接中', 'Connecting'],
    reconnecting: ['重连中', 'Reconnecting'],
    'waiting-credentials': ['等待凭据', 'Waiting for credentials'],
    'waiting-authorization': ['等待授权', 'Waiting for authorization'],
    disabled: ['已停用', 'Disabled'],
    failed: ['失败', 'Failed'],
    closed: ['已关闭', 'Closed'],
  }
  const pair = names[status.state]
  const base = pair === undefined ? status.state : copy(lang, pair[0], pair[1])
  if (status.state === 'connected' && typeof status.toolCount === 'number') {
    return copy(lang, `${base} · ${status.toolCount} 个工具`, `${base} · ${status.toolCount} tools`)
  }
  if ((status.state === 'reconnecting' || status.state === 'connecting') && typeof status.attempt === 'number') {
    return `${base} · ${status.maxAttempts === undefined ? String(status.attempt) : `${status.attempt}/${status.maxAttempts}`}`
  }
  return base
}

export function NativeStatusBadge(props: { lang: ViewProps['lang']; status: NativeMcpStatus | null | undefined }): React.ReactElement | null {
  const status = props.status
  if (status === null || status === undefined) return null
  return (
    <Badge tone={tone(status.state)} title={[status.lastError, status.reason].filter(Boolean).join(' · ') || undefined}>
      {label(props.lang, status)}
    </Badge>
  )
}

export function McpNativeNotice(props: { lang: ViewProps['lang']; onOpenPlugins: (() => void) | undefined }): React.ReactElement {
  const { lang } = props
  return (
    <Callout
      tone="info"
      action={props.onOpenPlugins === undefined ? undefined : (
        <Button onClick={props.onOpenPlugins}>{copy(lang, '打开官方插件页', 'Open Plugins')}</Button>
      )}
    >
      {copy(lang, '原生连接器已启用：原生管理的 MCP 行在此只读并显示宿主状态；新增、编辑、凭据、OAuth 与导入请到「插件 → 连接器」。工具级开关、分组和预设仍可使用。', 'Native Connectors is enabled: native MCP rows are read-only here with host status; add, edit, credentials, OAuth and imports belong in Plugins → Connectors. Tool-level switches, groups and presets still work here.')}
    </Callout>
  )
}
