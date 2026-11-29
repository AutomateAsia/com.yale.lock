'use strict';

const READ_TIMEOUT_MS = 8_000;

// Homey can deliver a response through the GET result, a report event, or both.
async function readReport(commandClass, get, reportName, args, decode, timeoutMs = READ_TIMEOUT_MS) {
  let timer;
  let onReport;
  try {
    return await new Promise((resolve, reject) => {
      let requested = false;
      const accept = report => {
        const result = decode(report);
        if (result !== undefined) resolve(result);
      };
      onReport = (command, report) => {
        if (requested && command?.name === reportName) accept(report);
      };

      commandClass.on('report', onReport);
      timer = setTimeout(reject, timeoutMs);
      Promise.resolve().then(() => {
        requested = true;
        return commandClass[get](args);
      }).then(accept).catch(reject);
    });
  } finally {
    clearTimeout(timer);
    if (onReport) commandClass.removeListener('report', onReport);
  }
}

module.exports = { READ_TIMEOUT_MS, readReport };
