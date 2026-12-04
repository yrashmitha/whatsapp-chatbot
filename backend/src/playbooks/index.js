'use strict';

/**
 * Chat playbooks by client. A client has one when a file named after its id
 * sits in this folder; everyone else gets null and the chat shows nothing.
 */
const cache = {};

function getPlaybook(clientId) {
  if (!clientId || !/^[a-z0-9_-]+$/i.test(clientId)) return null;
  if (cache[clientId] !== undefined) return cache[clientId];
  try {
    cache[clientId] = require(`./${clientId}.js`);
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') console.error(`[PLAYBOOK] ${clientId}:`, e.message);
    cache[clientId] = null;
  }
  return cache[clientId];
}

module.exports = { getPlaybook };
