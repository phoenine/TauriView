declare module "*.html?raw" {
  const markup: string;
  export default markup;
}

declare module "*.css?raw" {
  const styles: string;
  export default styles;
}

declare const __DESKTOP_TARGET__: "macos" | "windows" | "browser";
