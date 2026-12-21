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

function integerField(report, names, size) {
  for (const name of names) {
    const value = report?.[name] ?? report?.[name + ' (Raw)'];
    const max = size === 1 ? 0xff : 0xffff;
    if (Number.isInteger(value) && value >= 0 && value <= max) return value;

    const bytes = value?.type === 'Buffer' ? value.data : value;
    if (bytes?.length === size && (bytes instanceof Uint8Array || Array.isArray(bytes))
      && Array.from(bytes).every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 0xff)) {
      return size === 1 ? bytes[0] : (bytes[0] << 8) | bytes[1];
    }
  }
  return null;
}

function fingerprint(node) {
  const ids = [node.manufacturerId, node.productTypeId, node.productId].map(id => id?.value ?? id);
  return ids.every(id => Number.isInteger(id) && id >= 0 && id <= 0xffff)
    ? ids.map(id => '0x' + id.toString(16).padStart(4, '0')).join(' / ')
    : null;
}

module.exports = { READ_TIMEOUT_MS, fingerprint, integerField, readReport };
