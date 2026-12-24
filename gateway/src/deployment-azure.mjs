import { TableClient } from '@azure/data-tables'
import { ManagedIdentityCredential } from '@azure/identity'
import { BlobServiceClient, BlobSASPermissions, SASProtocol } from '@azure/storage-blob'
import { QueueClient } from '@azure/storage-queue'
import { randomUUID } from 'node:crypto'
import { addAbortSignal } from 'node:stream'
import { createDeployments, maxBytes } from './deployments.mjs'
import { submitGatewayBuild } from './build-requests.mjs'

export function createDeploymentBlobs(service, containerName) {
  const container = service.getContainerClient(containerName)
  return {
    async uploadUrl(name, now, expires) {
      const expiresOn = new Date(expires)
      const key = await service.getUserDelegationKey(new Date(now - 5 * 60_000), expiresOn)
      return container.getBlockBlobClient(name).generateUserDelegationSasUrl({
        expiresOn, permissions: BlobSASPermissions.parse('c'), protocol: SASProtocol.Https,
      }, key)
    },
    properties: name => container.getBlockBlobClient(name).getProperties(),
    remove: (name, etag) => container.getBlockBlobClient(name).deleteIfExists({ conditions: { ifMatch: etag } }),
    async upload(name, chunks, abortSignal) {
      const blob = container.getBlockBlobClient(name)
      // Concurrent attempts must not share staged blocks, even when only one commit can win.
      const attempt = randomUUID(), ids = [], block = Buffer.allocUnsafe(1024 ** 2)
      let total = 0, used = 0
      async function stage() {
        const id = Buffer.from(`${attempt}:${String(ids.length).padStart(2, '0')}`).toString('base64')
        await blob.stageBlock(id, block.subarray(0, used), used, { abortSignal })
        ids.push(id)
        used = 0
      }
      if (abortSignal) addAbortSignal(abortSignal, chunks)
      for await (const chunk of chunks.iterator({ destroyOnReturn: false })) {
        abortSignal?.throwIfAborted()
        total += chunk.length
        if (total > maxBytes) throw Object.assign(new Error('SOURCE_TOO_LARGE'), { expose: true, status: 413, code: 'SOURCE_TOO_LARGE' })
        for (let offset = 0; offset < chunk.length;) {
          const copied = chunk.copy(block, used, offset)
          used += copied
          offset += copied
          if (used === block.length) await stage()
        }
      }
      if (!total) throw Object.assign(new Error('INVALID_SOURCE'), { expose: true, status: 400, code: 'INVALID_SOURCE' })
      if (used) await stage()
      abortSignal?.throwIfAborted()
      await blob.commitBlockList(ids, { abortSignal, conditions: { ifNoneMatch: '*' }, blobHTTPHeaders: { blobContentType: 'application/gzip' } })
    },
  }
}

export function createAzureDeployments(config, log, getApp, fenceSettings, listApps) {
  const credential = new ManagedIdentityCredential({ clientId: config.clientId })
  const endpoint = new URL(config.containerUrl)
  const blobs = createDeploymentBlobs(new BlobServiceClient(endpoint.origin, credential), endpoint.pathname.slice(1))
  const table = new TableClient(config.tableEndpoint, config.tableName, credential)
  const queue = new QueueClient(config.queueUrl, credential)
  const { managedApps, acaVerified, autoPrepare, autoDelete, manualDeactivate, reservedApps, policySource } = config
  const service = createDeployments({ table, blobs, getApp, listApps, fenceSettings, enqueue: id => queue.sendMessage(id), cleanup: true, log,
    policySource, managedApps, acaVerified, autoPrepare, autoDelete, manualDeactivate, reservedApps,
    cleanupApps: acaVerified === true ? config.cleanupApps : undefined })
  if (acaVerified === true && (policySource === 'registry' || managedApps.size || autoPrepare)) {
    let running = false
    service.submitPendingBuild = async () => {
      if (running) return
      running = true
      try {
        const filter = "operation eq 'deploy' and status eq 'building' and gatewayBuildRequested eq true"
        for await (const row of table.listEntities({ queryOptions: { filter } })) {
          try { await submitGatewayBuild({ ...config, row, table, getApp, credential }) }
          catch { log('deployment: Gateway build submission not confirmed') }
        }
      } finally { running = false }
    }
  }
  return service
}
