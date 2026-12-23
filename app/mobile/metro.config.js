// The app imports the desktop app's pure modules (src/desktop.ts), so Metro watches those folders too. They import no
// packages but React (the updates flow's store); were one to, it would resolve from this app's node_modules, as
// app/desktop's may not be installed.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
const desktop = path.resolve(__dirname, "../desktop/src");
config.watchFolders = [
  path.resolve(__dirname, "../../fleetd/src/shared"),
  path.join(desktop, "shared"),
  path.join(desktop, "renderer/src/data"),
  path.join(desktop, "renderer/screens/automations"),
  path.join(desktop, "renderer/screens/connections"),
  path.join(desktop, "renderer/screens/gitHosts"),
  path.join(desktop, "renderer/screens/projects"),
  path.join(desktop, "renderer/screens/prs"),
  path.join(desktop, "renderer/screens/sessions"),
  path.join(desktop, "renderer/screens/settings"),
  path.join(desktop, "renderer/screens/updates"),
  path.join(desktop, "renderer/ui/primitives"),
];
config.resolver.nodeModulesPaths = [path.resolve(__dirname, "node_modules")];
// Defer evaluating secondary screens and seldom-used native wrappers until first read, cutting cold-start JS eval.
config.transformer = {
  ...config.transformer,
  getTransformOptions: async () => ({
    transform: {
      experimentalImportSupport: false,
      inlineRequires: true,
    },
  }),
};

module.exports = config;
