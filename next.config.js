const path = require('path')

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Next 16.5 makes `next dev` write managed blocks (agent rules and upgrade reminders) into the
  // tracked AGENTS.md. The build attestation refuses any dirty tracked tree (VERSION_CONFLICT on the
  // render enqueue), so the blocks are switched off instead of being committed into the repository
  // instructions. `AGENTS.md` stays the single source of the project rules.
  agentRules: false,
  experimental: {
    agentUpgrade: false,
  },
  outputFileTracingRoot: __dirname,
  outputFileTracingExcludes: {
    '/*': [
      './.apollo/**/*',
      './output/**/*',
    ],
  },
  webpack: (config) => {
    config.resolve.alias = {
      ...(config.resolve.alias || {}),
      remotion: path.resolve(__dirname, 'node_modules/remotion'),
      '@remotion/player': path.resolve(__dirname, 'node_modules/@remotion/player')
    }
    return config
  },
}
module.exports = nextConfig
