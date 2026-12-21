const path = require("node:path")
const { getDefaultConfig } = require("expo/metro-config")

const config = getDefaultConfig(__dirname)
const sdkRoot = path.resolve(__dirname, "../sdk")
config.watchFolders = [
  ...(config.watchFolders ?? []),
  // app.json disables on-demand export so these external directories remain indexed.
  path.resolve(__dirname, "../shared"),
  sdkRoot,
  path.resolve(__dirname, "../../assets/fonts/misans"),
  path.resolve(__dirname, "../../assets/fonts/noto-color-emoji"),
]

const resolveRequest = config.resolver.resolveRequest
config.resolver.resolveRequest = (context, specifier, platform) => {
  const resolve = resolveRequest ?? context.resolveRequest
  try {
    return resolve(context, specifier, platform)
  } catch (error) {
    // The shared SDK names ESM outputs in its imports; Metro bundles its TS sources.
    if (
      !context.originModulePath.startsWith(sdkRoot + path.sep) ||
      !/^\.\.?\//.test(specifier) ||
      !specifier.endsWith(".js")
    ) throw error
    return resolve(context, specifier.slice(0, -3), platform)
  }
}

module.exports = config
