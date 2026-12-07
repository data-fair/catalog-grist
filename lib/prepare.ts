import type { PrepareContext } from '@data-fair/types-catalogs'
import type { GristCapabilities } from './capabilities.ts'
import type { GristConfig } from '#types'
import axios from '@data-fair/lib-node/axios.js'

const MASK = '********'

/**
 * Move a secret out of the catalog config: store the plain value in secrets
 * and replace it with the mask. An empty value removes the secret, and an
 * already masked value keeps the existing secret.
 */
const extractSecret = (value: string | undefined, key: string, secrets: Record<string, string>): string | undefined => {
  if (value === undefined) {
    // A partial config update may omit the field: keep the existing secret.
    return secrets[key] ? MASK : undefined
  }
  if (value === '') {
    delete secrets[key]
    return undefined
  }
  if (value !== MASK) {
    secrets[key] = value
    return MASK
  }
  return value
}

export default async ({ catalogConfig, capabilities, secrets }: PrepareContext<GristConfig, GristCapabilities>) => {
  catalogConfig.apiKey = extractSecret(catalogConfig.apiKey, 'apiKey', secrets)!
  catalogConfig.dataFairApiKey = extractSecret(catalogConfig.dataFairApiKey, 'dataFairApiKey', secrets)

  if (!catalogConfig.url) {
    throw new Error('Grist catalog configuration requires a "url" property.')
  }
  try {
    const url = new URL(catalogConfig.url + '/api/orgs')
    await axios(url.toString(), {
      headers: { Authorization: `Bearer ${secrets.apiKey}` }
    })
  } catch (error) {
    console.error(`Error connecting to Grist API: ${error instanceof Error ? error.message : JSON.stringify(error)}`)
    throw new Error('Connection error to the Grist API, check the URL and the API key.')
  }

  return {
    catalogConfig,
    capabilities,
    secrets
  }
}
