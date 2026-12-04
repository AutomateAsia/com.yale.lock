'use strict';

const READ_TIMEOUT_MS = 8_000;

// Homey can deliver a response through the GET result, a report event, or both.
async function readReport(commandClass, get, reportName, args, decode, timeoutMs = READ_TIMEOUT_MS) {
  let timer;
  let onReport;
  try {
    return await new Promise((resolve, reject) => {
      let requested = false;
      let settled = false;
      let requestError;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        callback(value);
      };
      const accept = report => {
        if (settled) return;
        try {
          const result = decode(report);
          if (result !== undefined) finish(resolve, result);
        } catch (error) {
          finish(reject, error);
        }
      };
      onReport = (command, report) => {
        if (requested && command?.name === reportName) accept(report);
      };

      commandClass.on('report', onReport);
      timer = setTimeout(() => finish(reject, requestError), timeoutMs);
      Promise.resolve().then(() => {
        requested = true;
        return commandClass[get](args);
      }).then(accept, error => {
        // A rejected request can still be followed by a matching report event.
        requestError = error;
      });
    });
  } finally {
    clearTimeout(timer);
    if (onReport) commandClass.removeListener('report', onReport);
  }
}

module.exports = { READ_TIMEOUT_MS, readReport };
