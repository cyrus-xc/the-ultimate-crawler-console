'use strict';
// Takes the secrets out of a log text before it is stored or shown to a model: the value behind a name that marks a
// secret (key=value, a header, JSON, a URL), and any long opaque string.
const HEADER=/(\b(?:set-)?cookie|\bauthorization)(["']?\s*:\s*["']?)[^\r\n"']+/gi;
const NAMED=/(Bearer\s+|(?:[\w-]*(?:token|password|passwd|secret|cookie|authorization|session|sessionid|credential|signature)|api[_-]?key|\bsid|\bsign)["']?\s*[=:]\s*["']?)[^\s&;,"'}]+/gi;
const OPAQUE=/\b(?:[0-9a-f]{32,}|(?=[\w+-]*\d)(?=[\w+-]*[a-z])(?=[\w+-]*[A-Z])[\w+-]{32,}={0,2})/g;
const redactLog=text=>String(text||'').replace(HEADER,'$1$2<redacted>').replace(NAMED,'$1<redacted>').replace(OPAQUE,'<redacted>');
module.exports={redactLog};
