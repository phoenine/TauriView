declare module "*.html?raw" {
  const markup: string;
  export default markup;
}

declare const __DESKTOP_TARGET__: "macos" | "windows" | "browser";
