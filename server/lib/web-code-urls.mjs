const HTML_CODE_ASSET = /(\b(?:src|href)=)(["'])(\/(?!\/)[A-Za-z0-9_./-]+\.(?:css|js|mjs))(?:\?v=[^"']*)?\2/g;
const LOCAL_MODULE = /(\b(?:from|import)\s*\(?\s*)(["'])(\.\/[A-Za-z0-9_./-]+\.(?:js|mjs))(?:\?v=[^"']*)?\2/g;

export function versionWebCodeUrls(source, version, { html }) {
  return source.replace(html ? HTML_CODE_ASSET : LOCAL_MODULE,
    (_match, prefix, quote, asset) => `${prefix}${quote}${asset}?v=${version}${quote}`);
}
