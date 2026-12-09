import { defineConfig } from 'vite'

export default defineConfig({
  preview: {
    host: '0.0.0.0',
    port: 8085,
    allowedHosts: [
      'localhost',
      'dev-testroute-biz-1.nps2.aksnp.azure.kp.org',
      '.nps2.aksnp.azure.kp.org'
    ]
  }
})
