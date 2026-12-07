import type { CatalogPlugin, DeletePublicationContext, Publication, PublishDatasetContext } from '@data-fair/types-catalogs'
import type { GristConfig } from '#types'
import type { GristCapabilities } from './capabilities.ts'
import axios from '@data-fair/lib-node/axios.js'
import slug from 'slugify'

const PAGE_SIZE = 1000
const INSERT_BATCH_SIZE = 100
const LOG_EVERY = 10_000

type DataFairField = {
  key: string
  title?: string
  type?: string
  format?: string | null
  'x-calculated'?: boolean
}
type DataFairDataset = {
  id: string
  slug?: string
  title: string
  href?: string
  schema?: DataFairField[]
}
type LinesPage = { results?: Record<string, unknown>[], next?: string }
type Column = { source: string, key: string, label: string, type: string }
type GristTable = { id: string }
type GristColumn = { id: string, fields?: { type?: string } }
type GristRecord = { id: number }

/** Data Fair field type to Grist column type. Objects and arrays are stored as JSON text. */
export const gristColumnType = (field: DataFairField): string => {
  if (field.format === 'date') return 'Date'
  if (field.format === 'date-time') return 'DateTime'
  if (field.type === 'integer') return 'Int'
  if (field.type === 'number') return 'Numeric'
  if (field.type === 'boolean') return 'Bool'
  return 'Text'
}

/** Grist column and table identifiers are slugs; `id` is reserved by Grist. */
const sanitizeId = (name: string): string => {
  const base = slug.default(name, { lower: true, strict: true, replacement: '_' }) || 'field'
  return base === 'id' ? 'df_id' : base
}

const buildColumns = (fields: DataFairField[]): Column[] => {
  const used = new Set<string>()
  return fields.map(field => {
    const base = sanitizeId(field.key)
    let key = base
    for (let i = 2; used.has(key); i++) key = `${base}_${i}`
    used.add(key)
    return {
      source: field.key,
      key,
      label: field.title || field.key,
      type: gristColumnType(field)
    }
  })
}

const valueForColumn = (value: unknown): unknown => {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}

const apiBase = (catalogConfig: GristConfig, domain: string): string =>
  catalogConfig.url.includes('.getgrist.com')
    ? `${catalogConfig.url}/api`
    : `${catalogConfig.url}/o/${domain}/api`

const docUrl = (catalogConfig: GristConfig, domain: string, docId: string): string =>
  `${apiBase(catalogConfig, domain)}/docs/${encodeURIComponent(docId)}`

const docOrigin = (catalogConfig: GristConfig, domain: string, docId: string): string =>
  catalogConfig.url.includes('.getgrist.com')
    ? `${catalogConfig.url}/${encodeURIComponent(docId)}`
    : `${catalogConfig.url}/o/${domain}/${encodeURIComponent(docId)}`

const parseFolderId = (folderId: string): { domain: string, docId: string } => {
  const [domain, docPath] = folderId.split('|', 2)
  if (!domain || !docPath?.startsWith('/docs/')) {
    throw new Error('The destination of a Grist publication must be a document')
  }
  return { domain, docId: docPath.substring(6) }
}

const parseResourceId = (resourceId: string): { domain: string, docId: string, tableId: string } => {
  const [domain, docId, tableId] = resourceId.split('|', 3)
  if (!domain || !docId || !tableId) throw new Error(`Invalid Grist resource id: ${resourceId}`)
  return { domain, docId, tableId }
}

const gristRequest = async (method: 'get' | 'post', url: string, apiKey: string, data?: unknown): Promise<any> => {
  try {
    const res = await axios({ method, url, data, headers: { Authorization: `Bearer ${apiKey}` } })
    return res.data
  } catch (error: any) {
    const status = error.response?.status
    const detail = error.response?.data ? JSON.stringify(error.response.data) : error.message
    throw new Error(`Grist API error${status ? ` (HTTP ${status})` : ''}: ${detail}`)
  }
}

const linesUrl = (dataset: DataFairDataset, fields: DataFairField[]): string => {
  if (!dataset.href) throw new Error(`Dataset ${dataset.id} has no API URL`)
  const url = new URL(`${dataset.href.replace(/\/+$/, '')}/lines`)
  url.searchParams.set('size', String(PAGE_SIZE))
  url.searchParams.set('format', 'json')
  url.searchParams.set('select', fields.map(field => field.key).join(','))
  return url.href
}

const fetchLines = async (secrets: Record<string, string>, url: string): Promise<LinesPage> => {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (secrets.dataFairApiKey) headers['x-apiKey'] = secrets.dataFairApiKey

  try {
    const res = await axios(url, { headers, timeout: 300_000 })
    return res.data
  } catch (error: any) {
    const status = error.response?.status
    const hint = status === 401 || status === 403
      ? ' The dataset may be private: set a Data Fair API key in the catalog configuration to publish private datasets.'
      : ''
    throw new Error(`Failed to read the dataset from Data Fair${status ? ` (HTTP ${status})` : ''}: ${error.message}${hint}`)
  }
}

const tableColumns = (columns: Column[]): { id: string, fields: { label: string, type: string } }[] =>
  columns.map(column => ({ id: column.key, fields: { label: column.label, type: column.type } }))

const uniqueTableId = async (catalogConfig: GristConfig, apiKey: string, domain: string, docId: string, base: string): Promise<string> => {
  const data = await gristRequest('get', `${docUrl(catalogConfig, domain, docId)}/tables`, apiKey)
  const existing = new Set((data.tables ?? []).map((table: GristTable) => table.id))
  let tableId = base
  for (let i = 2; existing.has(tableId); i++) tableId = `${base}_${i}`
  return tableId
}

const createTable = async (catalogConfig: GristConfig, apiKey: string, domain: string, docId: string, tableId: string, columns: Column[]): Promise<void> => {
  await gristRequest('post', `${docUrl(catalogConfig, domain, docId)}/tables`, apiKey, {
    tables: [{ id: tableId, columns: tableColumns(columns) }]
  })
}

const addMissingColumns = async (catalogConfig: GristConfig, apiKey: string, domain: string, docId: string, tableId: string, columns: Column[]): Promise<void> => {
  const url = `${docUrl(catalogConfig, domain, docId)}/tables/${encodeURIComponent(tableId)}/columns`
  const data = await gristRequest('get', url, apiKey)
  const existing = new Set((data.columns ?? []).map((column: GristColumn) => column.id))
  const missing = columns.filter(column => !existing.has(column.key))
  if (missing.length > 0) await gristRequest('post', url, apiKey, { columns: tableColumns(missing) })
}

const clearRecords = async (catalogConfig: GristConfig, apiKey: string, domain: string, docId: string, tableId: string, log: PublishDatasetContext<GristConfig>['log']): Promise<void> => {
  const url = `${docUrl(catalogConfig, domain, docId)}/tables/${encodeURIComponent(tableId)}/records`
  let deleted = 0
  while (true) {
    const data = await gristRequest('get', `${url}?limit=1000`, apiKey)
    const ids: number[] = (data.records ?? []).map((record: GristRecord) => record.id)
    if (ids.length === 0) break
    await gristRequest('post', `${url}/delete`, apiKey, ids)
    deleted += ids.length
  }
  if (deleted > 0) await log.info(`Deleted ${deleted} existing rows from ${tableId}`)
}

const addRecords = async (catalogConfig: GristConfig, apiKey: string, domain: string, docId: string, tableId: string, columns: Column[], rows: Record<string, unknown>[]): Promise<void> => {
  if (rows.length === 0) return
  const records = rows.map(row => ({
    fields: Object.fromEntries(columns.map(column => [column.key, valueForColumn(row[column.source])]))
  }))
  await gristRequest('post', `${docUrl(catalogConfig, domain, docId)}/tables/${encodeURIComponent(tableId)}/records`, apiKey, { records })
}

/**
 * Publish a Data Fair dataset as a Grist table.
 *
 * - createResource: create a table in the selected Grist document
 * - replaceResource: add missing columns, then replace the table rows
 *
 * Grist has no atomic table swap, so a replace clears the rows before
 * inserting the new ones. A failure mid-way leaves a partially filled table.
 */
export const publishDataset = async (context: PublishDatasetContext<GristConfig, GristCapabilities>): ReturnType<CatalogPlugin['publishDataset']> => {
  const { catalogConfig, secrets, dataset, publication, log } = context
  const dataFairDataset = dataset as DataFairDataset
  const fields = (dataFairDataset.schema ?? []).filter(field => field.key && !field['x-calculated'])
  if (fields.length === 0) throw new Error('The dataset has no fields to publish')
  const columns = buildColumns(fields)

  let domain: string
  let docId: string
  let tableId: string
  if (publication.action === 'createResource') {
    if (!publication.remoteFolder?.id) throw new Error('No destination document selected')
    ;({ domain, docId } = parseFolderId(publication.remoteFolder.id))
    tableId = sanitizeId(dataFairDataset.slug || dataFairDataset.title || dataFairDataset.id)
  } else if (publication.action === 'replaceResource') {
    if (!publication.remoteResource?.id) throw new Error('No remote resource to replace')
    ;({ domain, docId, tableId } = parseResourceId(publication.remoteResource.id))
  } else {
    throw new Error(`Unsupported publication action: ${publication.action}`)
  }

  await log.step(`Publishing ${dataFairDataset.title} to Grist`)
  let url: string | undefined = linesUrl(dataFairDataset, fields)
  let page: LinesPage | undefined = await fetchLines(secrets, url)

  if (publication.action === 'createResource') {
    tableId = await uniqueTableId(catalogConfig, secrets.apiKey, domain, docId, tableId)
    await createTable(catalogConfig, secrets.apiKey, domain, docId, tableId, columns)
  } else {
    await addMissingColumns(catalogConfig, secrets.apiKey, domain, docId, tableId, columns)
    await clearRecords(catalogConfig, secrets.apiKey, domain, docId, tableId, log)
  }

  let total = 0
  let lastLogged = 0
  while (page) {
    const rows = page.results ?? []
    if (!Array.isArray(rows)) throw new Error('Unexpected Data Fair lines response')
    for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
      await addRecords(catalogConfig, secrets.apiKey, domain, docId, tableId, columns, rows.slice(i, i + INSERT_BATCH_SIZE))
    }
    total += rows.length
    if (total - lastLogged >= LOG_EVERY) {
      await log.info(`Copied ${total} rows to Grist`)
      lastLogged = total
    }
    url = page.next ? new URL(page.next, url).href : undefined
    page = url ? await fetchLines(secrets, url) : undefined
  }

  await log.info(`Published ${total} rows to ${tableId}`)
  return {
    ...publication,
    remoteResource: {
      id: `${domain}|${docId}|${tableId}`,
      title: tableId,
      url: docOrigin(catalogConfig, domain, docId)
    }
  } satisfies Publication
}

/** Delete the table created by a publication. */
export const deletePublication = async ({ catalogConfig, secrets, folderId, resourceId }: DeletePublicationContext<GristConfig>): ReturnType<CatalogPlugin['deletePublication']> => {
  if (!resourceId) {
    if (folderId) throw new Error('Grist publications do not create folders')
    throw new Error('No remote resource to delete')
  }
  const { domain, docId, tableId } = parseResourceId(resourceId)
  await gristRequest('post', `${docUrl(catalogConfig, domain, docId)}/apply`, secrets.apiKey, [['RemoveTable', tableId]])
}
