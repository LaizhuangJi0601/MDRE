/**
 * `highlight.js` only types the package main entry, which pulls in every
 * grammar. The notebook module imports the core runtime plus a small set of
 * grammars from `highlight.js/lib/core` to keep the bundle small.
 */
declare module 'highlight.js/lib/core' {
  import type { HLJSApi } from 'highlight.js';
  const hljs: HLJSApi;
  export default hljs;
}
