import { ConfigurationClient } from '../../src/configuration/configurationClient.js'

export const getIntegrationConfiguration = (name = 'MyNodeOPCUAClient', company = 'eos') => {
  const configuration = ConfigurationClient.getSimple(name, company)
  configuration.securityConfiguration = {
    validateServerCertificate: async () => ({ status: 'trusted' }),
  }
  return configuration
}
