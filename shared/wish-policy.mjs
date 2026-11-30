export const DEFAULT_SENTINEL_POLICY = Object.freeze({
  sentinel_error_threshold: 2,
  sentinel_immediate_codes: Object.freeze(['http_401', 'http_403', 'packet_too_large']),
});
