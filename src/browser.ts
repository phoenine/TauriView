// Browser previews use the development speech bridge. Keep the sandboxed
// iframe selection and layout fallbacks without inspecting the user agent.
export { platform } from "./windows";
export { webkit as readerHooks } from "./macos/webkit";
