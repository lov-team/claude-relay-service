function isLoggingDisabled() {
  return process.env.DISABLE_LOGGING === 'true'
}

function createRelayLogger(createOptions) {
  const winston = require('winston')
  return winston.createLogger(isLoggingDisabled() ? { silent: true } : createOptions())
}

module.exports = { isLoggingDisabled, createRelayLogger }
