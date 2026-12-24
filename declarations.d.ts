/// <reference types="unplugin-icons/types/web-components" />

declare module '*.css';
declare module '*.svg' {
  const source: string;
  export default source;
}
declare module '~icons/*';
