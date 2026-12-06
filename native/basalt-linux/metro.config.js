const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config')
const MetroSymlinksResolver = require('@rnx-kit/metro-resolver-symlinks')
const { withDesktopPlatforms } = require('basalt-core/metro-config')
const path = require('node:path')

const symlinkResolver = MetroSymlinksResolver()
const reactNativeEntry = require.resolve('react-native')

const config = mergeConfig(getDefaultConfig(__dirname), {
  watchFolders: [path.resolve(__dirname, '../..')],
  resolver: {
    resolveRequest: (context, moduleName, platform) => {
      if (moduleName === 'react-native') {
        return { type: 'sourceFile', filePath: reactNativeEntry }
      }
      return symlinkResolver(context, moduleName, platform)
    },
  },
})

module.exports = withDesktopPlatforms(config, {
  platforms: ['linux'],
  devServerPlatform: 'linux',
})
