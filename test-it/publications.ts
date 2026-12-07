import type { DeletePublicationContext, PublishDatasetContext } from '@data-fair/types-catalogs'
import type { GristConfig } from '#types'
import type { GristCapabilities } from '../lib/capabilities.ts'
import { after, beforeEach, describe, it } from 'node:test'
import nock from 'nock'
import assert from 'node:assert'
import { deletePublication, gristColumnType, publishDataset } from '../lib/publications.ts'
import { logFunctions } from './test-utils.ts'

const catalogConfig: GristConfig = {
  url: 'https://example.com',
  apiKey: '********'
}
const secrets = { apiKey: 'abcde' }

const dataset = {
  id: 'ds1',
  slug: 'my-dataset',
  title: 'My dataset',
  href: 'https://datafair.example.com/api/v1/datasets/ds1',
  schema: [
    { key: 'label', title: 'Label', type: 'string' },
    { key: 'price', type: 'number' },
    { key: 'active', type: 'boolean' },
    { key: 'created', type: 'string', format: 'date' },
    { key: 'updated', type: 'string', format: 'date-time' },
    { key: 'tags', type: 'array' },
    { key: 'weird key', type: 'string' },
    { key: 'id', type: 'integer' },
    { key: '_geoshape', type: 'string', 'x-calculated': true }
  ]
}
const row = {
  label: 'A',
  price: 1.5,
  active: true,
  created: '2024-01-01',
  updated: '2024-01-02T03:04:05Z',
  tags: ['x'],
  'weird key': 'v',
  id: 42,
  _geoshape: 'ignored'
}

const publish = (publication: any): Promise<any> => publishDataset({
  catalogConfig,
  secrets,
  dataset,
  publication,
  log: logFunctions
} as PublishDatasetContext<GristConfig, GristCapabilities>)

describe('publications', () => {
  beforeEach(() => {
    nock.cleanAll()
  })

  after(() => {
    nock.restore()
  })

  it('should map Data Fair field types to Grist column types', () => {
    assert.equal(gristColumnType({ key: 'a', type: 'string' }), 'Text')
    assert.equal(gristColumnType({ key: 'a', type: 'integer' }), 'Int')
    assert.equal(gristColumnType({ key: 'a', type: 'number' }), 'Numeric')
    assert.equal(gristColumnType({ key: 'a', type: 'boolean' }), 'Bool')
    assert.equal(gristColumnType({ key: 'a', type: 'string', format: 'date' }), 'Date')
    assert.equal(gristColumnType({ key: 'a', type: 'string', format: 'date-time' }), 'DateTime')
    assert.equal(gristColumnType({ key: 'a', type: 'object' }), 'Text')
  })

  it('should create a table with a unique name and add the dataset rows', async () => {
    nock('https://datafair.example.com')
      .get('/api/v1/datasets/ds1/lines')
      .query(true)
      .reply(200, { results: [row] })

    nock('https://example.com')
      .get('/o/org-1/api/docs/d1/tables')
      .reply(200, { tables: [{ id: 'mydataset' }] })

    let createBody: any
    nock('https://example.com')
      .post('/o/org-1/api/docs/d1/tables', body => { createBody = body; return true })
      .reply(200, { tables: [{ id: 'mydataset_2' }] })

    let recordsBody: any
    nock('https://example.com')
      .post('/o/org-1/api/docs/d1/tables/mydataset_2/records', body => { recordsBody = body; return true })
      .reply(200, { records: [1] })

    const res = await publish({ action: 'createResource', remoteFolder: { id: 'org-1|/docs/d1' } })

    assert.deepEqual(res.remoteResource, {
      id: 'org-1|d1|mydataset_2',
      title: 'mydataset_2',
      url: 'https://example.com/o/org-1/d1'
    })
    assert.deepEqual(createBody.tables[0].columns.map((column: any) => column.id), ['label', 'price', 'active', 'created', 'updated', 'tags', 'weird_key', 'df_id'])
    assert.deepEqual(createBody.tables[0].columns.map((column: any) => column.fields.type), ['Text', 'Numeric', 'Bool', 'Date', 'DateTime', 'Text', 'Text', 'Int'])
    assert.equal(createBody.tables[0].columns[0].fields.label, 'Label')
    assert.deepEqual(recordsBody.records[0].fields, {
      label: 'A',
      price: 1.5,
      active: true,
      created: '2024-01-01',
      updated: '2024-01-02T03:04:05Z',
      tags: '["x"]',
      weird_key: 'v',
      df_id: 42
    })
  })

  it('should add missing columns and replace the rows of an existing table', async () => {
    nock('https://datafair.example.com')
      .get('/api/v1/datasets/ds1/lines')
      .query(true)
      .reply(200, { results: [row] })

    nock('https://example.com')
      .get('/o/org-1/api/docs/d1/tables/my_dataset/columns')
      .reply(200, { columns: [{ id: 'label', fields: { type: 'Text' } }, { id: 'price', fields: { type: 'Numeric' } }] })

    let columnsBody: any
    nock('https://example.com')
      .post('/o/org-1/api/docs/d1/tables/my_dataset/columns', body => { columnsBody = body; return true })
      .reply(200, { columns: [] })

    nock('https://example.com')
      .get('/o/org-1/api/docs/d1/tables/my_dataset/records')
      .query({ limit: 1000 })
      .reply(200, { records: [{ id: 1 }, { id: 2 }] })
    nock('https://example.com')
      .post('/o/org-1/api/docs/d1/tables/my_dataset/records/delete', [1, 2])
      .reply(200)
    nock('https://example.com')
      .get('/o/org-1/api/docs/d1/tables/my_dataset/records')
      .query({ limit: 1000 })
      .reply(200, { records: [] })

    let recordsBody: any
    nock('https://example.com')
      .post('/o/org-1/api/docs/d1/tables/my_dataset/records', body => { recordsBody = body; return true })
      .reply(200, { records: [3] })

    const res = await publish({ action: 'replaceResource', remoteResource: { id: 'org-1|d1|my_dataset', title: 'my_dataset' } })

    assert.equal(res.remoteResource.id, 'org-1|d1|my_dataset')
    assert.deepEqual(columnsBody.columns.map((column: any) => column.id), ['active', 'created', 'updated', 'tags', 'weird_key', 'df_id'])
    assert.equal(recordsBody.records.length, 1)
  })

  it('should reject a destination that is not a document', async () => {
    nock('https://datafair.example.com')
      .get('/api/v1/datasets/ds1/lines')
      .query(true)
      .reply(200, { results: [] })

    await assert.rejects(
      publish({ action: 'createResource', remoteFolder: { id: '/orgs/1' } }),
      /must be a document/
    )
  })

  it('should remove the table when the publication is deleted', async () => {
    let applyBody: any
    nock('https://example.com')
      .post('/o/org-1/api/docs/d1/apply', body => { applyBody = body; return true })
      .reply(200)

    await deletePublication({
      catalogConfig,
      secrets,
      resourceId: 'org-1|d1|my_dataset',
      log: logFunctions
    } as DeletePublicationContext<GristConfig>)

    assert.deepEqual(applyBody, [['RemoveTable', 'my_dataset']])
  })
})
