// cors.js — rev 4.33 (ldp-shacl-api v1.5): CORS read headers for the ext's reserved routes.
// The ext only serves READ endpoints (+ POST validate/preview which are also read-only in
// effect): the remote pod's own auth still applies (401 without a token). No credentials mode,
// so Access-Control-Allow-Origin: * is correct. The write path is untouched (SQL-only).
// Pure helper on a res-like object → unit-testable without HTTP.
function applyCors(res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Accept, Authorization, Content-Type, If-None-Match');
  res.set('Access-Control-Expose-Headers', 'ETag, Link');
}

// true when the request is a CORS preflight on a reserved route → answer 204, no body.
function isPreflight(req) {
  return req.method === 'OPTIONS' && String(req.headers['access-control-request-method'] || '') !== '';
}

module.exports = { applyCors, isPreflight };
