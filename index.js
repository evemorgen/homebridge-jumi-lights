'use strict';

const { JumiPlatform, PLUGIN_NAME, PLATFORM_NAME } = require('./src/platform');

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, JumiPlatform);
};
