function kvUpstreamError(message, cause) {
  const error = new Error(message);
  error.code = 'KV_UPSTREAM';
  if (cause) error.cause = cause;
  return error;
}

async function fetchKvResult(baseUrl, token, path, options = {}) {
  let response;
  try {
    response = await fetch(`${String(baseUrl).replace(/\/+$/, '')}${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
    });
  } catch (cause) {
    throw kvUpstreamError('Redis request failed', cause);
  }

  if (!response || !response.ok) {
    throw kvUpstreamError(`Redis request failed with HTTP ${response && response.status}`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch (cause) {
    throw kvUpstreamError('Redis returned invalid JSON', cause);
  }
  if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'result')) {
    throw kvUpstreamError('Redis response is missing result');
  }
  return payload.result;
}

async function executeKvCommand(baseUrl, token, command) {
  if (!Array.isArray(command) || !command.length) throw kvUpstreamError('Redis command is invalid');
  return fetchKvResult(baseUrl, token, '', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
}

async function getJson(baseUrl, token, key) {
  const result = await fetchKvResult(baseUrl, token, `/get/${encodeURIComponent(key)}`);
  if (result === null) return null;
  if (result && typeof result === 'object') return result;
  if (typeof result !== 'string') throw kvUpstreamError('Redis value has an invalid type');
  try {
    return JSON.parse(result);
  } catch (cause) {
    throw kvUpstreamError('Redis value contains invalid JSON', cause);
  }
}

async function scanJsonValues(baseUrl, token, match, count = 300) {
  const rows = [];
  let cursor = '0';
  let iterations = 0;
  do {
    if (++iterations > 10000) throw kvUpstreamError('Redis scan did not terminate');
    const result = await fetchKvResult(
      baseUrl,
      token,
      `/scan/${encodeURIComponent(cursor)}?match=${encodeURIComponent(match)}&count=${count}`,
    );
    if (!Array.isArray(result) || result.length < 2 || !Array.isArray(result[1])) {
      throw kvUpstreamError('Redis scan returned an invalid result');
    }
    cursor = String(result[0]);
    const keys = result[1];
    if (!keys.length) continue;

    const values = await fetchKvResult(
      baseUrl,
      token,
      `/mget/${keys.map(key => encodeURIComponent(key)).join('/')}`,
    );
    if (!Array.isArray(values) || values.length < keys.length) {
      throw kvUpstreamError('Redis mget returned an invalid result');
    }
    keys.forEach((key, index) => {
      const raw = values[index];
      if (raw === null) return;
      if (raw && typeof raw === 'object') {
        rows.push({ key, data: raw });
        return;
      }
      if (typeof raw !== 'string') throw kvUpstreamError('Redis record has an invalid type');
      try {
        rows.push({ key, data: JSON.parse(raw) });
      } catch (cause) {
        throw kvUpstreamError('Redis record contains invalid JSON', cause);
      }
    });
  } while (cursor !== '0');
  return rows;
}

async function scanKeys(baseUrl, token, match, count = 300) {
  const keys = [];
  let cursor = '0';
  let iterations = 0;
  do {
    if (++iterations > 10000) throw kvUpstreamError('Redis scan did not terminate');
    const result = await fetchKvResult(
      baseUrl,
      token,
      `/scan/${encodeURIComponent(cursor)}?match=${encodeURIComponent(match)}&count=${count}`,
    );
    if (!Array.isArray(result) || result.length < 2 || !Array.isArray(result[1])) {
      throw kvUpstreamError('Redis scan returned an invalid result');
    }
    cursor = String(result[0]);
    for (const key of result[1]) if (typeof key === 'string') keys.push(key);
  } while (cursor !== '0');
  return keys;
}

module.exports = {
  executeKvCommand,
  fetchKvResult,
  getJson,
  kvUpstreamError,
  scanKeys,
  scanJsonValues,
};
