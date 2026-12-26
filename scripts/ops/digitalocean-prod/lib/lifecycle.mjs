// Steps shared by `subir` (including its failure path) and `desligar`.
import path from 'node:path'
import { PROD_DIR, api, buildSecretsEnv, destroyDroplet, getReservedIp, getVolume, loadStoredSecrets, must, remote, waitGlobalAction } from './prod.mjs'
import { dropletCostUsd } from './thresholds.mjs'

export const publicIp = (d) => d.networks?.v4?.find((n) => n.type === 'public')?.ip_address

/** Secrets go through SSH stdin into the tmpfs; the file is readable by root and the apollo group only and disappears with the droplet. */
export async function sendSecrets(ssh, cfg) {
  const env = buildSecretsEnv(await loadStoredSecrets(cfg))
  const r = await ssh.run('set -e; install -d -m 0750 -o root -g apollo /run/apollo; umask 037; cat > /run/apollo/secrets.env; chown root:apollo /run/apollo/secrets.env; chmod 0640 /run/apollo/secrets.env; wc -c < /run/apollo/secrets.env', { input: env, timeoutMs: 30_000 })
  if (r.code !== 0) throw new Error(`could not place the secrets file: ${r.stderr.slice(-200)}`)
  return { bytes: Number(r.stdout.trim()) }
}

/** The versioned scripts/units/env of this checkout replace the copies baked into the image (they hold no secret). */
export async function installRemoteFiles(ssh) {
  await ssh.upload(path.join(PROD_DIR, 'remote'), '/opt/apollo/prod/incoming')
  const r = await ssh.run(`set -e; cd /opt/apollo/prod/incoming; install -m 0755 *.sh /opt/apollo/prod/bin/; install -m 0644 Caddyfile /opt/apollo/prod/Caddyfile; install -m 0644 runtime.env /opt/apollo/prod/runtime.env; install -m 0644 apollo-web.service /etc/systemd/system/apollo-web.service; install -m 0644 'apollo-worker@.service' /etc/systemd/system/'apollo-worker@.service'; systemctl daemon-reload; rm -rf /opt/apollo/prod/incoming; echo installed`, { timeoutMs: 60_000 })
  if (!r.stdout.includes('installed')) throw new Error(`installing the versioned remote files failed: ${r.stderr.slice(-200)}`)
}

/**
 * Graceful stop and teardown of the production droplet: stop app (workers one at a time), verify dump, stop data, unmount, detach Volume,
 * unassign the Reserved IP, destroy the droplet (404 confirmed). Volume, IP and dumps are never deleted.
 * `monitor` is optional (used by desligar). Throws, leaving the droplet alive, if the dump or any safety step fails.
 */
export async function shutdownProd({ cfg, droplet, ssh, ev, monitor = null, skipDump = false }) {
  const steps = {}
  const run = async (name, fn) => { const t = Date.now(); const out = await fn(); steps[name] = { seconds: Number(((Date.now() - t) / 1000).toFixed(1)) }; ev.event(`shutdown-${name}`, out && typeof out === 'object' ? out : {}); return out }
  await run('secrets', async () => sendSecrets(ssh, cfg))
  await run('stop-app', async () => (await remote(ssh, 'stop-app', { timeoutMs: 300_000 })).json)
  let dump = null
  if (!skipDump) dump = await run('dump', async () => (await remote(ssh, 'dump --rotate', { timeoutMs: 900_000 })).json)
  await run('stop-data', async () => (await remote(ssh, 'stop-data', { timeoutMs: 300_000 })).json)
  await run('unmount', async () => (await remote(ssh, 'unmount', { timeoutMs: 120_000 })).json)
  if (monitor) { await monitor.stop() }
  const vol = await getVolume(cfg.volume.id)
  if (vol.droplet_ids?.includes(droplet.id)) {
    await run('detach-volume', async () => {
      const a = must(await api('POST', `/v2/volumes/${cfg.volume.id}/actions`, { type: 'detach', droplet_id: droplet.id, region: cfg.region }), 'detach volume').action
      await waitGlobalAction(a.id, 300_000)
      return { action: a.id }
    })
  }
  const ip = await getReservedIp(cfg.reservedIp.address)
  if (ip.droplet?.id === droplet.id) {
    await run('unassign-ip', async () => {
      const a = must(await api('POST', `/v2/reserved_ips/${cfg.reservedIp.address}/actions`, { type: 'unassign' }), 'unassign ip').action
      await waitGlobalAction(a.id, 300_000)
      return { action: a.id }
    })
  }
  const gone = await run('destroy-droplet', async () => destroyDroplet(droplet.id))
  const hourly = (must(await api('GET', '/v2/sizes?per_page=200'), 'sizes').sizes.find((s) => s.slug === droplet.size_slug))?.price_hourly ?? 0.18762
  const cost = dropletCostUsd(hourly, Date.parse(droplet.created_at), Date.now())
  return { dump, steps, gone, costUsd: cost, hourly, minutes: Number(((Date.now() - Date.parse(droplet.created_at)) / 60_000).toFixed(1)) }
}

/** After destroy: nothing of ours may be left running and the persistent resources must be free and intact. */
export async function verifyPersistentFree(cfg) {
  const droplets = must(await api('GET', `/v2/droplets?tag_name=${cfg.tag}&per_page=200`), 'list droplets').droplets ?? []
  const vol = await getVolume(cfg.volume.id)
  const ip = await getReservedIp(cfg.reservedIp.address)
  return { dropletsWithTag: droplets.length, volumeAttachedTo: vol.droplet_ids ?? [], volumeSizeGb: vol.size_gigabytes, reservedIpAssignedTo: ip.droplet?.id ?? null, ok: droplets.length === 0 && !(vol.droplet_ids?.length) && !ip.droplet }
}
