#!/usr/bin/env node
// Persistent infrastructure of Apollo production-on-demand: Volume, Reserved IP, firewall, application secrets (Brain) and the DNS record.
// Idempotent: every step looks for what already exists (by name/ids in prod.config.json) before creating. Never deletes anything.
//   node infra.mjs [resources|secrets|dns|all]   (default: all)
import { Evidence, acquireOwner, api, brainAdd, brainGet, cloudflareSession, ensureProdFirewall, generateAppSecrets, loadConfig, log, must, myIp, parseEnvLines, saveConfig, todayDir } from './lib/prod.mjs'

const step = process.argv[2] ?? 'all'
const cfg = loadConfig()
const release = acquireOwner('infra')
const ev = new Evidence(todayDir(), 'infra')

async function resources() {
  // Volume (ext4 formatted by DigitalOcean at creation; the remote controller refuses to format anything).
  const vols = must(await api('GET', `/v2/volumes?name=${cfg.volume.name}&region=${cfg.region}`), 'list volumes').volumes
  let vol = vols.find((v) => v.name === cfg.volume.name)
  if (!vol) {
    vol = must(await api('POST', '/v2/volumes', { name: cfg.volume.name, region: cfg.region, size_gigabytes: cfg.volume.sizeGb, filesystem_type: 'ext4', description: 'Apollo Video production data (Postgres, MinIO, dumps, Caddy state). Persistent: never delete.', tags: [cfg.tag] }), 'create volume').volume
    ev.event('volume-created', { id: vol.id, name: vol.name, sizeGb: vol.size_gigabytes, region: cfg.region })
  } else ev.event('volume-exists', { id: vol.id, sizeGb: vol.size_gigabytes })
  cfg.volume.id = vol.id

  // Reserved IP (created unassigned in the region; `subir` assigns it to the droplet).
  if (!cfg.reservedIp.address) {
    const r = must(await api('POST', '/v2/reserved_ips', { region: cfg.region }), 'create reserved ip').reserved_ip
    cfg.reservedIp.address = r.ip
    ev.event('reserved-ip-created', { ip: r.ip, region: cfg.region })
  } else {
    const r = must(await api('GET', `/v2/reserved_ips/${cfg.reservedIp.address}`), 'get reserved ip').reserved_ip
    ev.event('reserved-ip-exists', { ip: r.ip, region: r.region.slug, droplet: r.droplet?.id ?? null })
  }

  const ip = await myIp()
  const fw = await ensureProdFirewall(ip, cfg)
  cfg.firewallId = fw.id
  ev.event('firewall', { id: fw.id, action: fw.action })
  saveConfig(cfg)
}

async function secrets() {
  if (cfg.brainSecretsMemoryId) {
    const m = parseEnvLines((await brainGet(cfg.brainSecretsMemoryId)).content ?? '')
    ev.event('secrets-exist', { memory: cfg.brainSecretsMemoryId, keys: [...m.keys()] })
    return
  }
  const generated = generateAppSecrets()
  const content = ['# Apollo Video, producao sob demanda (DigitalOcean). Segredos gerados em 2026-12-25 pelo infra.mjs; lidos pelo subir.mjs e enviados por stdin ao tmpfs do droplet.',
    '# UI_LOGIN_USERNAME / UI_LOGIN_PASSWORD = login do dono em https://apollo.alpesd.com.br. Nunca no repo.',
    ...[...generated].map(([k, v]) => `${k}=${v}`)].join('\n')
  const id = await brainAdd({ title: 'Apollo Video producao (DO sob demanda): segredos da aplicacao', content, tags: ['apollo-video', 'credentials', 'producao'], kind: 'fact' })
  const back = parseEnvLines((await brainGet(id)).content ?? '')
  const missing = [...generated.keys()].filter((k) => back.get(k) !== generated.get(k))
  if (missing.length) throw new Error(`Brain memory #${id} read back differs for ${missing.join(', ')}`)
  cfg.brainSecretsMemoryId = id
  saveConfig(cfg)
  ev.event('secrets-stored', { memory: id, keys: [...generated.keys()] })
}

async function dns() {
  if (!cfg.reservedIp.address) throw new Error('reserved ip not created yet (run resources first)')
  const cf = await cloudflareSession({ domain: cfg.domain })
  try {
    const found = (await cf.list(cfg.domain)).json.result ?? []
    ev.write('dns-before.json', found.map((r) => ({ id: r.id, type: r.type, name: r.name, content: r.content, proxied: r.proxied, ttl: r.ttl })))
    const wanted = { type: 'A', name: cfg.domain, content: cfg.reservedIp.address, proxied: false, ttl: 120, comment: 'Apollo Video production on demand (Reserved IP, DNS only: uploads > 100 MB and Caddy HTTP-01)' }
    const others = found.filter((r) => r.type !== 'A')
    if (others.length) throw new Error(`${cfg.domain} has non-A records (${others.map((r) => r.type).join(',')}); refusing to touch them`)
    const a = found.find((r) => r.type === 'A')
    let rec
    if (!a) rec = (await cf.create(wanted))
    else if (a.content === wanted.content && a.proxied === false) { ev.event('dns-already-ok', { id: a.id, content: a.content }); cfg.dnsRecordId = a.id; saveConfig(cfg); return }
    else rec = await cf.update(a.id, wanted)
    if (!rec.ok) throw new Error(`Cloudflare DNS write failed: HTTP ${rec.status} ${JSON.stringify(rec.json.errors ?? '').slice(0, 300)}`)
    cfg.dnsRecordId = rec.json.result.id
    saveConfig(cfg)
    ev.event('dns-written', { id: rec.json.result.id, previous: a ? { content: a.content, proxied: a.proxied } : null, now: { content: wanted.content, proxied: false } })
  } finally {
    const revoked = await cf.revoke().catch(() => false)
    ev.event('cloudflare-token-revoked', { revoked })
    if (!revoked) log('WARN: temporary Cloudflare token was not revoked; it expires on its own in 2 h')
  }
}

try {
  if (step === 'resources' || step === 'all') await resources()
  if (step === 'secrets' || step === 'all') await secrets()
  if (step === 'dns' || step === 'all') await dns()
  ev.write('infra-state.json', { volume: cfg.volume, reservedIp: cfg.reservedIp, firewallId: cfg.firewallId, brainSecretsMemoryId: cfg.brainSecretsMemoryId, dnsRecordId: cfg.dnsRecordId })
} catch (e) { ev.event('infra-failed', { error: String(e.message ?? e) }); process.exitCode = 1 } finally { release() }
