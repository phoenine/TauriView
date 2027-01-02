declare module "*.html?raw" {
  const markup: string;
  export default markup;
}

declare module "*.css?inline" {
  const styles: string;
  export default styles;
}

declare const __DESKTOP_TARGET__: "macos" | "windows" | "browser";
declare const __APP_VERSION__: string;
