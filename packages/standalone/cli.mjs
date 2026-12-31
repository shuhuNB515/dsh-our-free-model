#!/usr/bin/env node
import path from 'node:path'
import { startStandalone } from './service.mjs'

const usage = `Our Free Model 独立本地服务
用法：node packages/standalone/cli.mjs [选项]

  --host <地址>             监听地址，默认 127.0.0.1（亦可用 OFM_HOST）
  --port <端口>             监听端口，默认 18900（冲突时自动选择可用端口；亦可用 OFM_PORT）
  --allow-non-loopback      显式允许绑定非本机地址（亦可用 OFM_ALLOW_NON_LOOPBACK=1）；必须同时提供管理员令牌
  --admin-token <令牌>      非本机绑定时的管理面板管理员令牌，至少 24 位（亦可用 OFM_ADMIN_TOKEN，与推理/LAN Key 隔离）
  --allowed-origin <来源>   非本机反向代理场景允许的浏览器 Origin，可重复（亦可用 OFM_ALLOWED_ORIGINS 逗号分隔）
  --data-dir <目录>         数据目录，默认 OFM_HOME 或 ~/.our-free-model
  --no-refresh              跳过启动与周期刷新；仍可手动刷新和推理
  --probe                   已停用（保留兼容）：自动探测不会发送任何请求
  --no-native               不加载原生渠道宿主（默认加载随包锁定的扩展 bundle）
  --lan                     启用并保存 LAN 推理中继（独立密钥，管理页仍仅限本机）
  --no-lan                  关闭并保存 LAN 推理中继
  --lan-port <端口>         保存 LAN 期望端口，默认 0；不会单独开启中继
  --help                    显示帮助
`

function parsePort(value, label = '端口') {
  if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error(`${label}必须为 0 到 65535 的整数`)
  return Number(value)
}

function truthyEnv(value) {
  return typeof value === 'string' && /^(?:1|true|yes)$/i.test(value.trim())
}

async function main() {
  const options = {}
  const allowedOrigins = []
  const env = process.env ?? {}
  if (typeof env.OFM_HOST === 'string' && env.OFM_HOST.trim() !== '') {
    options.host = env.OFM_HOST.trim()
  }
  if (typeof env.OFM_PORT === 'string' && env.OFM_PORT.trim() !== '') {
    options.port = parsePort(env.OFM_PORT.trim(), 'OFM_PORT')
  }
  if (truthyEnv(env.OFM_ALLOW_NON_LOOPBACK)) {
    options.allowNonLoopback = true
  }
  if (typeof env.OFM_ADMIN_TOKEN === 'string' && env.OFM_ADMIN_TOKEN.trim() !== '') {
    options.adminToken = env.OFM_ADMIN_TOKEN.trim()
  }
  if (typeof env.OFM_ALLOWED_ORIGINS === 'string' && env.OFM_ALLOWED_ORIGINS.trim() !== '') {
    for (const item of env.OFM_ALLOWED_ORIGINS.split(',')) {
      if (item.trim() !== '') allowedOrigins.push(item.trim())
    }
  }
  for (let index = 2; index < process.argv.length; index++) {
    const flag = process.argv[index]
    if (flag === '--help') { process.stdout.write(usage); return }
    if (flag === '--no-refresh') { options.refresh = false; continue }
    if (flag === '--probe') { options.probe = true; continue }
    if (flag === '--no-native') { options.nativeCandidate = null; continue }
    if (flag === '--allow-non-loopback') { options.allowNonLoopback = true; continue }
    if (flag === '--lan' || flag === '--no-lan') { options.lanEnabled = flag === '--lan'; continue }
    if (!['--host', '--port', '--data-dir', '--lan-port', '--admin-token', '--allowed-origin'].includes(flag) || !process.argv[index + 1] || process.argv[index + 1].startsWith('--')) {
      throw new Error(`未知选项或缺少参数：${flag}`)
    }
    const value = process.argv[++index]
    if (flag === '--port' || flag === '--lan-port') {
      options[flag === '--port' ? 'port' : 'lanPort'] = parsePort(value)
    } else if (flag === '--host') {
      options.host = value.trim()
    } else if (flag === '--admin-token') {
      options.adminToken = value.trim()
    } else if (flag === '--allowed-origin') {
      allowedOrigins.push(value.trim())
    } else options.dataDir = path.resolve(value)
  }
  if (allowedOrigins.length > 0) options.allowedOrigins = allowedOrigins
  // The locked native bundle is the product default. Embedded and test callers
  // still opt in explicitly; the CLI mirrors the desktop host.
  const service = await startStandalone({
    ...options,
    nativeCandidate: options.nativeCandidate === null ? null : 'auto',
    backgroundLocalHub: true,
  })
  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    void service.close().catch(error => {
      process.stderr.write(`停止失败：${error.message}\n`)
      process.exitCode = 1
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  if (service.nonLoopback) {
    process.stdout.write(`${service.product} ${service.version}\n监听地址（非本机显式开启）：${service.bindUrl}\n健康检查：${service.url}/healthz\n管理页面：${service.managementUrl}（使用已配置的管理员令牌登录，与推理/LAN Key 隔离）\nAPI：${service.url}/v1\nAPI Key 保存在：${service.keyFile}\n`)
  } else {
    process.stdout.write(`${service.product} ${service.version}\n管理页面（10 分钟内一次性登录）：${service.managementUrl}\nAPI：${service.url}/v1\nAPI Key 保存在：${service.keyFile}\n`)
  }
  if (service.lan.running) {
    process.stdout.write(`LAN API：${service.lan.baseUrls.join(', ') || `端口 ${service.lan.port}`}\nLAN Key：请在本机管理接口中查看（独立于本机 API Key）\n`)
  } else if (service.lan.error) process.stderr.write(`${service.lan.error}\n`)
}

main().catch(error => {
  process.stderr.write(`启动失败：${error.code === 'EEXIST' ? '数据目录已有服务运行，或 service.lock 的归属无法确认；请先退出已有服务。Windows 和 Linux 会自动回收已确认进程退出的陈旧锁。' : error.message}\n`)
  process.exitCode = 1
})
