// Metro config — Expo 58 loads this automatically when present
// (no metro.config.js existed, so the default config applied).
//
// WHY inlineRequires: the web entry bundle is ~4.55 MB raw before first
// paint (speed audit 30 Nov); inlineRequires defers each module's
// evaluation until first require instead of running the whole graph at
// startup, so first paint waits on less JS. It is the stock Expo
// recommendation for this exact cost and changes no module's behaviour
// — only when its top-level code runs.
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
config.transformer.inlineRequires = true;

module.exports = config;
